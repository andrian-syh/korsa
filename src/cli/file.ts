import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { listDeleted, listVersions } from '../core/history.js';
import { readVaultDoc } from '../core/vault-doc.js';
import { createVaultItem, deleteVaultItem, listFolder, NEW_ITEM_KINDS, renameVaultItem, restoreVaultItem, writeVaultFile, type NewItemKind } from '../core/vault-files.js';
import { boolFlag, stringFlag, type ParsedArgs } from './args.js';
import { vaultValidator } from './pipeline.js';
import { commandAuthor, projectFlag } from './project.js';

const USAGE = [
  'Usage:',
  '  korsa file list [folder] [--json]    folders and files of the vault, or of one folder, such as projects',
  '  korsa file read <path> [--json]      with --json: also the sha256 that --base takes',
  '  korsa file write <path> [--base <sha256>] [--from <file>]   without --from: reads the text from stdin',
  '  korsa file new <rule|skill|agent> <name> --description "..." [--shared]',
  '  korsa file rename <path> <new-name>',
  '  korsa file delete <path> [--base <sha256>]',
  '  korsa file history [path]            without a path: files deleted on this device',
  '  korsa file restore <path> [version]',
].join('\n');

function newText(from: string | undefined): string {
  if (from !== undefined) return fs.readFileSync(path.resolve(from), 'utf8');
  if (process.stdin.isTTY) throw new Error('korsa file write needs the text on stdin, or --from <file>');
  return fs.readFileSync(0, 'utf8');
}

export async function cmdFile(args: ParsedArgs): Promise<number> {
  const [sub, target, extra] = args.positional;
  if (!sub || sub === 'help') {
    console.log(USAGE);
    return 0;
  }
  const homeDir = path.resolve(stringFlag(args.flags, 'home') ?? os.homedir());
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? loadMachineConfig(homeDir).defaultVaultDir ?? process.cwd());
  const project = projectFlag(args.flags, vaultDir);
  const print = (result: unknown, text: string) => console.log(boolFlag(args.flags, 'json') ? JSON.stringify(result, null, 2) : text);
  const warnLinks = (links: string[]) => {
    if (links.length > 0) console.warn(`WARN: these files still link to the old name: ${links.join(', ')}`);
  };

  if (sub === 'history' && !target) {
    const deleted = listDeleted({ vaultDir, homeDir });
    print(deleted, deleted.map((d) => `${d.version.replacedAt}  ${d.path}`).join('\n') || 'No deleted files on this device.');
    return 0;
  }
  if (sub === 'list') {
    const listed = listFolder(vaultDir, target ?? '');
    print(listed, [...listed.folders.map((f) => `${f.path}/  (${f.files} ${f.files === 1 ? 'file' : 'files'})`), ...listed.files.map((f) => f.title ? `${f.path}  ${f.title}` : f.path)].join('\n'));
    return 0;
  }
  if (!target) throw new Error(`korsa file ${sub} needs more arguments.\n${USAGE}`);
  const ctx = { vaultDir, homeDir, by: commandAuthor(args.flags, homeDir), validate: vaultValidator({ vaultDir, homeDir, project }, target) };

  switch (sub) {
    case 'read': {
      const { path: relPath, content, sha256 } = readVaultDoc(vaultDir, target);
      if (boolFlag(args.flags, 'json')) console.log(JSON.stringify({ path: relPath, sha256, content }, null, 2));
      else process.stdout.write(content);
      return 0;
    }
    case 'write': {
      const res = await writeVaultFile(ctx, { relPath: target, content: newText(stringFlag(args.flags, 'from')), baseSha256: stringFlag(args.flags, 'base') });
      print(res, `${res.status === 'written' ? 'saved' : 'unchanged'} ${res.path}`);
      return 0;
    }
    case 'new': {
      if (!NEW_ITEM_KINDS.includes(target as NewItemKind)) {
        const hint = target === 'topic' ? '. A topic starts with its first fact: korsa mem add --topic <name> "<fact>"' : '';
        throw new Error(`korsa file new cannot create "${target}". Expected: ${NEW_ITEM_KINDS.join(' | ')}${hint}`);
      }
      if (!extra) throw new Error(`korsa file new ${target} requires a <name>`);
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
      const res = await deleteVaultItem(ctx, target, stringFlag(args.flags, 'base'));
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

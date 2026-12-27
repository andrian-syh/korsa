import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { collectExport, EXPORT_SCOPES, writeExport, type ExportScope } from '../core/export.js';
import { applyImport, IMPORT_LIMITS, planImport, type ImportPlan } from '../core/import.js';
import { resolvePlaneAPaths, toPosixRelPath } from '../core/paths.js';
import type { ArchiveFile } from '../core/zip.js';
import { boolFlag, csvFlag, stringFlag, type ParsedArgs } from './args.js';
import { importValidator } from './pipeline.js';
import { commandAuthor, projectFlag } from './project.js';

function resolveContext(args: ParsedArgs, mayCreate = false) {
  const homeDir = path.resolve(stringFlag(args.flags, 'home') ?? os.homedir());
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? loadMachineConfig(homeDir).defaultVaultDir ?? process.cwd());
  // A complete export can create the vault, so an import also works before there is a korsa.yaml.
  const isVault = fs.existsSync(resolvePlaneAPaths(vaultDir).vaultConfigFile);
  const project = projectFlag(args.flags, vaultDir) ?? (isVault || !mayCreate ? loadVaultConfig(vaultDir).defaultProject : 'default');
  return { homeDir, vaultDir, project };
}

export function cmdExport(args: ParsedArgs): number {
  const target = args.positional[0];
  if (!target) throw new Error('korsa export requires a target: a new folder, or a file that ends in .zip, .md, or .json');
  const { vaultDir, project } = resolveContext(args);
  const paths = csvFlag(args.flags, 'files');
  const scope = (stringFlag(args.flags, 'scope') ?? (paths.length > 0 ? 'files' : 'vault')) as ExportScope;
  if (!EXPORT_SCOPES.includes(scope)) throw new Error(`Invalid --scope "${scope}": expected ${EXPORT_SCOPES.join(' | ')}`);
  const exported = collectExport({ vaultDir, scope, project, paths });
  writeExport(exported, path.resolve(target), boolFlag(args.flags, 'force'));
  if (boolFlag(args.flags, 'json')) console.log(JSON.stringify({ target: path.resolve(target), manifest: exported.manifest }, null, 2));
  else console.log(`Exported ${exported.files.length} file(s) to ${path.resolve(target)}`);
  return 0;
}

/** Reads a file, or every file below a folder. Links are never followed. */
function readUploads(source: string): ArchiveFile[] {
  const root = path.resolve(source);
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) throw new Error(`Nothing found at "${root}"`);
  if (stat.isFile()) {
    if (stat.size > IMPORT_LIMITS.totalBytes) throw new Error(`"${root}" is larger than ${IMPORT_LIMITS.totalBytes} bytes`);
    return [{ path: path.basename(root), content: fs.readFileSync(root) }];
  }
  if (!stat.isDirectory()) throw new Error(`"${root}" is not a file or a folder`);
  const out: ArchiveFile[] = [];
  let total = 0;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') walk(abs);
      if (!entry.isFile()) continue;
      total += fs.statSync(abs).size;
      if (out.length >= IMPORT_LIMITS.files || total > IMPORT_LIMITS.totalBytes) {
        throw new Error(`"${root}" holds more than ${IMPORT_LIMITS.files} files or ${IMPORT_LIMITS.totalBytes} bytes. Import a smaller folder, such as its .claude folder`);
      }
      out.push({ path: toPosixRelPath(path.join(path.basename(root), path.relative(root, abs))), content: fs.readFileSync(abs) });
    }
  };
  walk(root);
  return out;
}

const REASONS: Record<string, string> = {
  same: 'already in the vault',
  generated: 'written by korsa itself',
  settings: 'this vault keeps its own settings',
  different: 'a different file is in the vault',
  empty: 'empty file',
  'too-large': 'larger than 8 MB',
  missing: 'listed in the export, but not in it',
  case: 'differs only in case from',
  collision: 'reword this fact, because its id belongs to another one in the topic:',
};

function printPlan({ rows, ignored }: ImportPlan): void {
  for (const r of rows) {
    const why = [REASONS[r.reason], r.detail].filter(Boolean).join(' ');
    const flags = [r.edited && 'changed after the export', r.runsCommands && 'CAN RUN COMMANDS'].filter(Boolean).join(', ');
    console.log(`${r.action.padEnd(8)} ${r.target ?? r.source}${why ? ` (${why})` : ''}${flags ? ` [${flags}]` : ''}`);
  }
  if (ignored.length > 0) console.log(`${ignored.length} other file(s) ignored`);
}

/** Exits 1 while a conflict or a rejected file is left, so a script notices. */
export async function cmdImport(args: ParsedArgs): Promise<number> {
  if (args.positional.length === 0) throw new Error('korsa import requires one or more files or folders');
  const { vaultDir, homeDir, project } = resolveContext(args, true);
  const uploads = args.positional.flatMap(readUploads);
  let options = { uploads, project, replace: [] as string[] };
  const first = planImport(vaultDir, options);
  if (boolFlag(args.flags, 'replace')) {
    options = { ...options, replace: first.rows.flatMap((r) => (r.action === 'conflict' && r.target ? [r.target] : [])) };
  }
  const dryRun = boolFlag(args.flags, 'dry-run');
  const result = dryRun
    ? { ...planImport(vaultDir, options), written: [] }
    : await applyImport({ vaultDir, homeDir, by: commandAuthor(args.flags, homeDir), validate: importValidator({ vaultDir, homeDir, project }, first.rows) }, options);
  if (boolFlag(args.flags, 'json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printPlan(result);
    console.log(dryRun ? 'Dry run: nothing was written.' : `Imported ${result.written.length} file(s). Run "korsa sync" to pass them to your agents.`);
  }
  return result.rows.some((r) => r.action === 'conflict' || r.action === 'reject') ? 1 : 0;
}

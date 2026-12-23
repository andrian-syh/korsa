// Exports of the vault. docs/format.md describes every shape, and import.ts reads them back.

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, sha256 } from './fs-atomic.js';
import { isDerivedCatalogRelPath, isMemoryRelPath, isTextFile, listPlaneAFiles } from './plane-a.js';
import { validateKebabSlug } from './paths.js';
import { assertNoSecretsInBytes } from './secrets.js';
import { compareAscii } from './sort.js';
import { readVaultBytes, VaultDocError } from './vault-doc.js';
import { filesOf } from './vault-files.js';
import { writeZip, type ArchiveFile } from './zip.js';

export const EXPORT_FORMAT = 1;
export const MANIFEST_FILE = 'korsa-export.json';
export const EXPORT_SCOPES = ['vault', 'project', 'memory', 'files'] as const;
export type ExportScope = (typeof EXPORT_SCOPES)[number];
export const EXPORT_SHAPES = ['zip', 'md', 'json'] as const;
export type ExportShape = (typeof EXPORT_SHAPES)[number];

export interface ExportManifest {
  format: number;
  scope: ExportScope;
  project?: string;
  files: Array<{ path: string; sha256: string }>;
}

export interface VaultExport {
  manifest: ExportManifest;
  files: ArchiveFile[];
}

export interface ExportOptions {
  vaultDir: string;
  scope: ExportScope;
  /** The project of the scopes `project` and `memory`. */
  project: string;
  /** Vault paths of the scope `files`. A SKILL.md stands for its whole folder. */
  paths?: readonly string[];
}

/** Collects the files of an export. The generated catalog is never part of it. */
export function collectExport({ vaultDir, scope, project, paths = [] }: ExportOptions): VaultExport {
  validateKebabSlug(project, 'project');
  const inProject = (p: string) => p.startsWith(`projects/${project}/`);
  const wanted = scope === 'files' ? new Set(paths.flatMap((p) => {
    if (!readVaultBytes(vaultDir, p)) throw new VaultDocError('not-found', `Document not found: ${p}`);
    return filesOf(vaultDir, p);
  })) : null;
  const matches = (p: string) =>
    wanted ? wanted.has(p)
    : scope === 'project' ? inProject(p)
    : scope === 'memory' ? isMemoryRelPath(p) && (inProject(p) || p.startsWith('shared/'))
    : true;

  const files = listPlaneAFiles(vaultDir)
    .filter((f) => !isDerivedCatalogRelPath(f.relPath) && matches(f.relPath))
    .map((f) => ({ path: f.relPath, content: readVaultBytes(vaultDir, f.relPath)! }));
  if (files.length === 0) throw new VaultDocError('not-found', 'There is nothing to export');
  for (const f of files) assertNoSecretsInBytes(f.content, f.path);
  return {
    manifest: {
      format: EXPORT_FORMAT,
      scope,
      ...(scope === 'project' || scope === 'memory' ? { project } : {}),
      files: files.map((f) => ({ path: f.path, sha256: sha256(f.content) })),
    },
    files,
  };
}

const isText = (f: ArchiveFile) => isTextFile(f.path, f.content) && Buffer.from(f.content.toString('utf8'), 'utf8').equals(f.content);

/**
 * One readable Markdown file. Each file follows a marker whose token appears nowhere in the content,
 * so a file that shows such a marker cannot be mistaken for one.
 */
function renderMarkdown({ manifest, files }: VaultExport): string {
  const binary = files.find((f) => !isText(f));
  if (binary) throw new Error(`"${binary.path}" is not text, so it does not fit in one Markdown file. Export a ZIP instead`);
  const text = files.map((f) => f.content.toString('utf8'));
  let token = sha256(JSON.stringify(manifest)).slice(0, 12);
  while (text.some((t) => t.includes(token))) token = sha256(token).slice(0, 12);
  return [`<!-- korsa-export:${token} ${JSON.stringify(manifest)} -->`, ...files.map((f, i) => `<!-- ${token} ${f.path} -->\n${text[i]}`), ''].join('\n');
}

function renderJson({ manifest, files }: VaultExport): string {
  const entries = files.map((f, i) => ({ ...manifest.files[i], ...(isText(f) ? { text: f.content.toString('utf8') } : { base64: f.content.toString('base64') }) }));
  return `${JSON.stringify({ korsaExport: { ...manifest, files: entries } }, null, 2)}\n`;
}

const manifestFile = ({ manifest }: VaultExport): ArchiveFile => ({ path: MANIFEST_FILE, content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) });

export function packExport(exported: VaultExport, shape: ExportShape): Buffer {
  if (shape === 'zip') return writeZip([manifestFile(exported), ...exported.files]);
  return Buffer.from(shape === 'md' ? renderMarkdown(exported) : renderJson(exported), 'utf8');
}

export function exportName({ manifest: { scope, project } }: VaultExport, shape: ExportShape): string {
  return `korsa-${[scope, project].filter(Boolean).join('-')}.${shape}`;
}

/** Writes an export to `target`: a file by its extension, or else a new folder. */
export function writeExport(exported: VaultExport, target: string, force = false): string[] {
  const shape = EXPORT_SHAPES.find((s) => path.extname(target).toLowerCase() === `.${s}`);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (shape) {
    if (stat && !force) throw new Error(`"${target}" already exists. Pass --force to replace it`);
    atomicWriteFileSync(target, packExport(exported, shape));
    return [target];
  }
  if (path.extname(target)) throw new Error(`Cannot export to "${path.extname(target)}". Use .zip, .md, .json, or a folder name`);
  if (stat && (!stat.isDirectory() || fs.readdirSync(target).length > 0)) throw new Error(`"${target}" already exists and is not an empty folder`);
  for (const f of [manifestFile(exported), ...exported.files]) atomicWriteFileSync(path.join(target, f.path), f.content);
  return exported.files.map((f) => f.path).sort(compareAscii);
}

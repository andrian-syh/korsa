// Create, rename, delete, and restore vault items. The command line and the dashboard both call these.

import fs from 'node:fs';
import path from 'node:path';
import { formatMarkdownWithFrontmatter, normalizeLf, parseFrontmatter } from './frontmatter.js';
import { listDeleted, listVersions, moveHistory, readVersion } from './history.js';
import { toPosixRelPath, validateKebabSlug, validatePortableRelPath } from './paths.js';
import { isDerivedCatalogRelPath, isMemoryRelPath, isTextFile, listPlaneAFiles, runsCommands } from './plane-a.js';
import { changeVaultFiles, MAX_DOC_BYTES, readVaultBytes, saveVaultDoc, VaultDocError, type VaultWriteContext } from './vault-doc.js';
import { compareAscii } from './sort.js';
import { withVaultLock } from './vault-lock.js';

export const NEW_ITEM_KINDS = ['rule', 'skill', 'agent'] as const;
export type NewItemKind = (typeof NEW_ITEM_KINDS)[number];

export interface VaultItem {
  kind: NewItemKind | 'topic';
  slug: string;
}

const KIND_OF_FOLDER = { rules: 'rule', agents: 'agent', topics: 'topic' } as const;

/** The rule, skill, agent, or topic a path holds. Other files have a fixed name. */
export function itemOf(relPath: string): VaultItem | null {
  const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(relPath);
  if (skill) return { kind: 'skill', slug: skill[1] };
  const other = /^(?:shared|projects\/[^/]+)\/(rules|agents|topics)\/([^/]+)\.md$/.exec(relPath);
  return other ? { kind: KIND_OF_FOLDER[other[1] as keyof typeof KIND_OF_FOLDER], slug: other[2] } : null;
}

/** The title a person reads: the one in the frontmatter, or else the first heading. */
export function titleOf(markdown: string): string | null {
  const { data, body } = parseFrontmatter(markdown);
  const title = typeof data.title === 'string' ? data.title : /^# +(.+)$/m.exec(body)?.[1];
  return title?.replace(/\s+/g, ' ').trim() || null;
}

export interface FolderListing {
  /** Folders right inside this one, with the number of files in and below each. */
  folders: Array<{ path: string; files: number }>;
  files: Array<{ path: string; bytes: number; title: string | null }>;
}

/** What stands in one folder of the vault, or at its top without a name. */
export function listFolder(vaultDir: string, folder = ''): FolderListing {
  const name = toPosixRelPath(folder).replace(/^(?:\.\/)+|^\.$/, '').replace(/\/+$/, '');
  const prefix = name ? `${name}/` : '';
  const inside = listPlaneAFiles(vaultDir).filter((f) => f.relPath.startsWith(prefix));
  if (inside.length === 0) throw new VaultDocError('not-found', name ? `The vault has no folder "${name}" with files. "korsa file list" shows the folders it has` : `There is no vault at "${vaultDir}"`);
  const folders = new Map<string, number>();
  const files: FolderListing['files'] = [];
  for (const { relPath, bytes } of inside) {
    const slash = relPath.indexOf('/', prefix.length);
    if (slash >= 0) {
      const sub = relPath.slice(0, slash);
      folders.set(sub, (folders.get(sub) ?? 0) + 1);
    } else {
      const title = relPath.endsWith('.md') && bytes <= MAX_DOC_BYTES ? titleOf(fs.readFileSync(path.join(vaultDir, relPath), 'utf8')) : null;
      files.push({ path: relPath, bytes, title });
    }
  }
  return { folders: [...folders].map(([sub, count]) => ({ path: sub, files: count })).sort((a, b) => compareAscii(a.path, b.path)), files };
}

/** Whether korsa lets a person delete the file. */
export const isRemovable = (relPath: string) => relPath !== 'korsa.yaml' && !isDerivedCatalogRelPath(relPath);

/** The name without case and look-alike letters: macOS opens `hooks.yaml` under a name with a long s (U+017F). */
const foldedName = (relPath: string) => validatePortableRelPath(relPath).normalize('NFKC').toLowerCase();

/** The project that owns a path, or null for a path outside projects/. */
export const projectOfPath = (relPath: string): string | null => /^projects\/([^/]+)/.exec(foldedName(relPath))?.[1] ?? null;

/**
 * Throws when an agent must not change the file itself. Memory has its own tools, which keep every
 * line, and an agent that could write settings or commands could give itself more rights.
 */
export function assertAgentMayChange(relPath: string): void {
  const rel = foldedName(relPath);
  if (isDerivedCatalogRelPath(rel)) throw new VaultDocError('read-only', `"${relPath}" is generated from the memory of the project`);
  if (isMemoryRelPath(rel)) {
    throw new VaultDocError('read-only', `"${relPath}" is memory. Use korsa_memory_add, korsa_memory_patch, korsa_decision_add, or korsa_handoff_set, which keep what was there`);
  }
  assertNoSettings(relPath);
}

/** Throws for a file that holds settings or starts programs, whatever way an agent would change it. */
export function assertNoSettings(relPath: string): void {
  const rel = foldedName(relPath);
  if (rel === 'korsa.yaml' || runsCommands(rel)) {
    throw new VaultDocError('read-only', `Only a person changes "${relPath}", because it holds settings or starts programs. Tell them what to change and why`);
  }
}

/** Saves a text file for someone who read it first. Without the hash they read, only a new file is written. */
export async function writeVaultFile(ctx: VaultWriteContext, options: { relPath: string; content: string; baseSha256?: string }) {
  const { relPath, content, baseSha256 } = options;
  if (!content.trim()) throw new VaultDocError('invalid', `"${relPath}" would be empty. Delete the file instead`);
  requireBase(ctx.vaultDir, relPath, baseSha256);
  return saveVaultDoc({ ...ctx, relPath, content, baseSha256: baseSha256 ?? null });
}

export function requireBase(vaultDir: string, relPath: string, baseSha256: string | undefined): void {
  if (baseSha256 === undefined && readVaultBytes(vaultDir, relPath)) {
    throw new VaultDocError('exists', `"${relPath}" already exists. Read it first, and send the sha256 you got`);
  }
}

/** A skill is its whole folder. Every other item is one file. */
export function filesOf(vaultDir: string, relPath: string): string[] {
  if (itemOf(relPath)?.kind !== 'skill') return [relPath];
  const folder = relPath.slice(0, -'SKILL.md'.length);
  return listPlaneAFiles(vaultDir).map((f) => f.relPath).filter((p) => p.startsWith(folder));
}

function requireBytes(vaultDir: string, relPath: string): Buffer {
  const bytes = readVaultBytes(vaultDir, relPath);
  if (!bytes) throw new VaultDocError('not-found', `Document not found: ${relPath}`);
  return bytes;
}

/** Files that link to an item, so a rename or delete can name what it breaks. A project never reads the files of another one. */
export function findLinks(vaultDir: string, relPath: string): string[] {
  const item = itemOf(relPath);
  if (!item) return [];
  const own = new Set(filesOf(vaultDir, relPath));
  const link = `${item.kind} \`${item.slug}\``;
  const owner = projectOfPath(relPath);
  return listPlaneAFiles(vaultDir).filter((f) => {
    if (own.has(f.relPath) || f.bytes > MAX_DOC_BYTES || isDerivedCatalogRelPath(f.relPath) || !isTextFile(f.relPath)) return false;
    const reader = projectOfPath(f.relPath);
    if (owner && reader && owner !== reader) return false;
    // The listing holds only real files of the vault, so the checks of readVaultBytes would only cost time.
    const abs = path.join(vaultDir, f.relPath);
    const text = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
    if (text.includes(link) || (item.kind === 'topic' && text.includes(`\`${item.slug}#`))) return true;
    if (item.kind !== 'skill' || itemOf(f.relPath)?.kind !== 'agent') return false;
    const { skills } = parseFrontmatter(text).data;
    return (Array.isArray(skills) ? skills : String(skills ?? '').split(',')).some((s) => String(s).trim() === item.slug);
  }).map((f) => f.relPath);
}

export async function createVaultItem(ctx: VaultWriteContext, options: {
  kind: NewItemKind;
  slug: string;
  description: string;
  /** Project that owns a rule or agent. Without one it is shared by every project. */
  project?: string;
}): Promise<{ path: string }> {
  const { kind } = options;
  const slug = validateKebabSlug(options.slug, `${kind} name`);
  const description = options.description.replace(/\s+/g, ' ').trim();
  if (!description) throw new Error(`A new ${kind} needs a description, because agents read it to decide when to use the ${kind}`);
  const base = options.project ? `projects/${validateKebabSlug(options.project, 'project')}` : 'shared';
  const relPath = kind === 'skill' ? `skills/${slug}/SKILL.md` : `${base}/${kind}s/${slug}.md`;
  if (readVaultBytes(ctx.vaultDir, relPath)) throw new VaultDocError('exists', `"${relPath}" already exists`);

  const fields = kind === 'rule' ? { id: slug, description, trigger: 'model_decision', priority: 2 } : { name: slug, description };
  const title = slug.charAt(0).toUpperCase() + slug.slice(1).replaceAll('-', ' ');
  await changeVaultFiles(ctx, new Map([[relPath, formatMarkdownWithFrontmatter(fields, `# ${title}`)]]), { relPath, sha256: null });
  return { path: relPath };
}

/** Changes the name in the frontmatter without touching the rest of the file. */
function withName(raw: string, item: VaultItem, slug: string): string {
  const field = item.kind === 'skill' || item.kind === 'agent' ? 'name' : 'id';
  if (parseFrontmatter(raw).data[field] !== item.slug) return raw;
  return normalizeLf(raw).replace(new RegExp(`^${field}:.*$`, 'm'), `${field}: ${slug}`);
}

export async function renameVaultItem(ctx: VaultWriteContext, relPath: string, newSlug: string): Promise<{ path: string; linkedFrom: string[] }> {
  const from = validatePortableRelPath(relPath);
  const item = itemOf(from);
  if (!item) throw new VaultDocError('read-only', `"${from}" has a fixed name. Only rules, skills, agents, and topics can be renamed`);
  const slug = validateKebabSlug(newSlug, `${item.kind} name`);
  const rename = (p: string) => (item.kind === 'skill' ? `skills/${slug}/${p.slice(`skills/${item.slug}/`.length)}` : path.posix.join(path.posix.dirname(p), `${slug}.md`));
  const to = rename(from);
  if (to === from) return { path: from, linkedFrom: [] };
  const linkedFrom = findLinks(ctx.vaultDir, from);
  // A fact added to a topic between the read and the write would stay behind under the old name.
  const { files, saved } = withVaultLock(ctx.vaultDir, () => {
    // A file system that ignores case finds the old file under a name that differs only in case.
    if (to.toLowerCase() !== from.toLowerCase() && readVaultBytes(ctx.vaultDir, to)) throw new VaultDocError('exists', `"${to}" already exists`);
    const bytes = requireBytes(ctx.vaultDir, from);
    const files = filesOf(ctx.vaultDir, from);
    const removed = files.map((p) => [p, null] as const);
    const added = files.map((p) => [rename(p), p === from ? withName(bytes.toString('utf8'), item, slug) : requireBytes(ctx.vaultDir, p)] as const);
    return { files, saved: changeVaultFiles(ctx, new Map<string, string | Buffer | null>([...removed, ...added])) };
  });
  await saved;
  for (const p of files) moveHistory(ctx, p, rename(p));
  return { path: to, linkedFrom };
}

export async function deleteVaultItem(ctx: VaultWriteContext, relPath: string, baseSha256?: string): Promise<{ deleted: string[]; linkedFrom: string[] }> {
  const rel = validatePortableRelPath(relPath);
  if (!isRemovable(rel)) throw new VaultDocError('read-only', `"${rel}" cannot be deleted, because korsa needs it`);
  requireBytes(ctx.vaultDir, rel);
  const linkedFrom = findLinks(ctx.vaultDir, rel);
  const deleted = filesOf(ctx.vaultDir, rel);
  await changeVaultFiles(ctx, new Map(deleted.map((p) => [p, null])), baseSha256 === undefined ? undefined : { relPath: rel, sha256: baseSha256 });
  return { deleted, linkedFrom };
}

/** Brings back one version, by default the newest. A deleted skill returns with every file deleted with it. */
export async function restoreVaultItem(ctx: VaultWriteContext, relPath: string, versionId?: string, baseSha256?: string): Promise<{ restored: string[] }> {
  const rel = validatePortableRelPath(relPath);
  const id = versionId ?? listVersions(ctx, rel)[0]?.id;
  const content = id === undefined ? null : readVersion(ctx, rel, id);
  if (!id || !content) throw new VaultDocError('not-found', `No earlier version of "${rel}" was found on this device`);
  if (readVaultBytes(ctx.vaultDir, rel)) {
    await changeVaultFiles(ctx, new Map([[rel, content]]), baseSha256 === undefined ? undefined : { relPath: rel, sha256: baseSha256 });
    return { restored: [rel] };
  }
  const changes = new Map<string, Buffer>([[rel, content]]);
  const skillMatch = /^skills\/([^/]+)\//.exec(rel);
  if (skillMatch) {
    const folder = `skills/${skillMatch[1]}/`;
    const skillMd = `${folder}SKILL.md`;
    const skillVersions = listVersions(ctx, skillMd);
    if (rel === skillMd) {
      const batch = (skillVersions[0]?.id ?? id).slice(0, 13);
      for (const { path: p, version } of listDeleted(ctx)) {
        if (p === rel || !p.startsWith(folder) || !version.id.startsWith(batch)) continue;
        const bytes = readVersion(ctx, p, version.id);
        if (bytes) changes.set(p, bytes);
      }
    } else if (!readVaultBytes(ctx.vaultDir, skillMd) && skillVersions[0]) {
      const batch = skillVersions[0].id.slice(0, 13);
      const skillBytes = readVersion(ctx, skillMd, skillVersions[0].id);
      if (skillBytes) changes.set(skillMd, skillBytes);
      for (const { path: p, version } of listDeleted(ctx)) {
        if (p === rel || p === skillMd || !p.startsWith(folder) || !version.id.startsWith(batch)) continue;
        const bytes = readVersion(ctx, p, version.id);
        if (bytes) changes.set(p, bytes);
      }
    }
  }
  await changeVaultFiles(ctx, changes);
  return { restored: [...changes.keys()] };
}

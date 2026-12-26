import fs from 'node:fs';
import path from 'node:path';
import { normalizeLf } from './frontmatter.js';
import { atomicWriteFileSync, sha256, toWriteBuffer } from './fs-atomic.js';
import { keepVersions, type HistoryContext } from './history.js';
import { assertNoSymlinkEscape, resolveInside, validatePortableRelPath } from './paths.js';
import { isAlias, isDerivedCatalogRelPath, isIgnoredName, isPlaneARelPath } from './plane-a.js';
import { assertNoSecretsInBytes } from './secrets.js';
import { withVaultLock } from './vault-lock.js';
import { noteWriter } from './writers.js';

export const MAX_DOC_BYTES = 2 * 1024 * 1024;

export type VaultDocErrorCode =
  | 'outside-vault'
  | 'read-only'
  | 'not-found'
  | 'exists'
  | 'not-a-file'
  | 'too-large'
  | 'binary'
  | 'stale'
  | 'invalid';

export class VaultDocError extends Error {
  constructor(
    readonly code: VaultDocErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VaultDocError';
  }
}

export interface VaultDoc {
  path: string;
  absPath: string;
  content: string;
  /** Hash of the bytes on disk. Send it back when saving to detect a change made in between. */
  sha256: string;
}

function locate(vaultDir: string, relPath: string): { rel: string; abs: string } {
  const rel = validatePortableRelPath(relPath);
  if (!isPlaneARelPath(rel)) throw new VaultDocError('outside-vault', `"${rel}" is not a path in the vault. A path starts with core/, projects/<project>/, shared/, or skills/`);
  const abs = resolveInside(vaultDir, rel, 'Vault document');
  assertNoSymlinkEscape(vaultDir, abs, 'Vault document');
  // The rules for a file go by its name, so a second name would get around them.
  if (isAlias(vaultDir, abs)) throw new VaultDocError('outside-vault', `"${rel}" is another name for a file. Use its full name`);
  return { rel, abs };
}

/** Bytes of an existing text file, or null when nothing is there. */
function readTextBytes(rel: string, abs: string): Buffer | null {
  if (!fs.existsSync(abs)) return null;
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new VaultDocError('not-a-file', `Path is not a regular file: ${rel}`);
  if (stat.size > MAX_DOC_BYTES) throw new VaultDocError('too-large', `Document exceeds 2 MB limit: ${rel}`);
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) throw new VaultDocError('binary', `Binary file cannot be opened as text: ${rel}`);
  return buf;
}

export function readVaultDoc(vaultDir: string, relPath: string): VaultDoc {
  const { rel, abs } = locate(vaultDir, relPath);
  const buf = readTextBytes(rel, abs);
  if (!buf) throw new VaultDocError('not-found', `Document not found: ${rel}`);
  return { path: rel, absPath: abs, content: normalizeLf(buf.toString('utf8')), sha256: sha256(buf) };
}

/** Bytes of a vault file of any type, or null when it does not exist. */
export function readVaultBytes(vaultDir: string, relPath: string): Buffer | null {
  const { rel, abs } = locate(vaultDir, relPath);
  if (!fs.existsSync(abs)) return null;
  if (!fs.statSync(abs).isFile()) throw new VaultDocError('not-a-file', `Path is not a regular file: ${rel}`);
  return fs.readFileSync(abs);
}

export interface VaultWriteContext extends HistoryContext {
  /** Compiles the vault as it is on disk and rejects when it cannot. */
  validate: () => Promise<unknown>;
  /** Who makes the change, as `<agent>:<device>`. The list of changes shows it. */
  by?: string;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Deletes a file, and the folder of a skill once it is empty, because a skill folder needs SKILL.md. */
export function removeVaultFile(vaultDir: string, abs: string): void {
  fs.rmSync(abs, { force: true });
  const skillsDir = path.join(path.resolve(vaultDir), 'skills');
  for (let dir = path.dirname(abs); dir.startsWith(skillsDir + path.sep) && fs.existsSync(dir) && fs.readdirSync(dir).every((name) => name !== '.git' && isIgnoredName(name)); dir = path.dirname(dir)) {
    fs.rmSync(dir, { recursive: true });
  }
}

/**
 * The one way a person's change reaches the vault. Applies all files or none, keeps the replaced bytes
 * as versions, and undoes the change when the vault stops compiling. `null` removes a file.
 */
export async function changeVaultFiles(
  ctx: VaultWriteContext,
  changes: ReadonlyMap<string, string | Buffer | null>,
  /** `sha256` is null for a file that must not exist yet. */
  base?: { relPath: string; sha256: string | null },
): Promise<void> {
  type Change = { rel: string; abs: string; next: Buffer | null; previous: Buffer | null };
  // Removing first lets a rename change only the case of a name.
  const put = (files: readonly Change[], side: 'next' | 'previous') => {
    for (const f of files) if (f[side] === null) removeVaultFile(ctx.vaultDir, f.abs);
    for (const f of files) if (f[side] !== null) atomicWriteFileSync(f.abs, f[side]);
  };
  const files = withVaultLock(ctx.vaultDir, () => {
    const found = [...changes].map(([relPath, content]): Change => {
      const { rel, abs } = locate(ctx.vaultDir, relPath);
      const next = content === null ? null : toWriteBuffer(content);
      if (next) assertNoSecretsInBytes(next, rel);
      return { rel, abs, next, previous: readVaultBytes(ctx.vaultDir, rel) };
    });
    const seen = found.find((f) => f.rel === base?.relPath);
    if (base && seen && (seen.previous && sha256(seen.previous)) !== base.sha256) {
      if (base.sha256 === null) throw new VaultDocError('exists', `"${seen.rel}" already exists. Read it first, and send the sha256 you got`);
      throw new VaultDocError('stale', seen.previous ? `"${seen.rel}" changed on disk after it was opened` : `"${seen.rel}" was deleted after it was opened`);
    }
    keepVersions(ctx, found.flatMap((f) => (f.previous ? [{ relPath: f.rel, content: f.previous }] : [])));
    try {
      put(found, 'next');
    } catch (err) {
      put(found, 'previous');
      throw err;
    }
    return found;
  });
  // The lock is free while the vault compiles, so a file that someone else changed since then stays as it is.
  const swap = (from: 'next' | 'previous', to: 'next' | 'previous') => withVaultLock(ctx.vaultDir, () => {
    const same = ({ rel, [from]: mine }: Change) => {
      const now = readVaultBytes(ctx.vaultDir, rel);
      return now === null || mine === null ? now === mine : now.equals(mine);
    };
    const [ours, theirs] = [files.filter(same), files.filter((f) => !same(f))];
    put(ours, to);
    return theirs.map((f) => f.rel);
  });
  const failure = () => ctx.validate().then(() => null, messageOf);
  const note = () => noteWriter(ctx, ctx.by, files.map((f) => ({ relPath: f.rel, content: f.next })));
  const after = await failure();
  if (after === null) return note();
  const kept = swap('next', 'previous');
  // With two broken files, fixing either one still leaves an error, so an error elsewhere must not block the fix.
  const before = await failure();
  if (before !== null && (after === before || !files.some((f) => after.includes(f.rel)))) {
    swap('previous', 'next');
    return note();
  }
  throw new VaultDocError('invalid', `Save rolled back: ${after}${kept.length > 0 ? `. Not rolled back, because it changed again since: ${kept.join(', ')}` : ''}`);
}

/** Saves one text file. */
export async function saveVaultDoc(options: VaultWriteContext & {
  relPath: string;
  content: string;
  /** Hash the edit started from, or null for a new file. The save is refused when the file on disk no longer matches it. */
  baseSha256?: string | null;
}): Promise<{ path: string; status: 'written' | 'skipped'; sha256: string }> {
  const { rel, abs } = locate(options.vaultDir, options.relPath);
  if (isDerivedCatalogRelPath(rel)) {
    throw new VaultDocError('read-only', 'Derived catalog.yaml is generated automatically and cannot be edited directly');
  }
  const content = normalizeLf(options.content);
  if (Buffer.byteLength(content) > MAX_DOC_BYTES) {
    throw new VaultDocError('too-large', `Document exceeds 2 MB limit: ${rel}`);
  }
  const current = readTextBytes(rel, abs);
  const hash = sha256(content);
  if (current && sha256(current) === hash) return { path: rel, status: 'skipped', sha256: hash };
  await changeVaultFiles(options, new Map([[rel, content]]), options.baseSha256 === undefined ? undefined : { relPath: rel, sha256: options.baseSha256 });
  return { path: rel, status: 'written', sha256: hash };
}

import fs from 'node:fs';
import { normalizeLf } from './frontmatter.js';
import { sha256, writeWithRollback } from './fs-atomic.js';
import { assertNoSymlinkEscape, resolveInside, validatePortableRelPath } from './paths.js';
import { isDerivedCatalogRelPath, isPlaneARelPath } from './plane-a.js';
import { assertNoSecrets } from './secrets.js';

export const MAX_DOC_BYTES = 2 * 1024 * 1024;

export type VaultDocErrorCode =
  | 'outside-vault'
  | 'read-only'
  | 'not-found'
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
  if (!isPlaneARelPath(rel)) throw new VaultDocError('outside-vault', `Path "${rel}" is outside Plane A tiers`);
  const abs = resolveInside(vaultDir, rel, 'Vault document');
  assertNoSymlinkEscape(vaultDir, abs, 'Vault document');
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

/** Saves one vault file, and restores the previous bytes when `validate` rejects the result. */
export async function saveVaultDoc(options: {
  vaultDir: string;
  relPath: string;
  content: string;
  /** Hash the edit started from. The save is refused when the file on disk no longer matches it. */
  baseSha256?: string;
  validate: () => Promise<unknown>;
}): Promise<{ path: string; status: 'written' | 'skipped'; sha256: string }> {
  const { rel, abs } = locate(options.vaultDir, options.relPath);
  if (isDerivedCatalogRelPath(rel)) {
    throw new VaultDocError('read-only', 'Derived catalog.yaml is generated automatically and cannot be edited directly');
  }
  const content = normalizeLf(options.content);
  if (Buffer.byteLength(content) > MAX_DOC_BYTES) {
    throw new VaultDocError('too-large', `Document exceeds 2 MB limit: ${rel}`);
  }
  assertNoSecrets(content, rel);

  const current = readTextBytes(rel, abs);
  if (options.baseSha256 !== undefined && (!current || sha256(current) !== options.baseSha256)) {
    throw new VaultDocError(
      'stale',
      current ? `"${rel}" changed on disk after it was opened` : `"${rel}" was deleted after it was opened`,
    );
  }
  try {
    const status = await writeWithRollback(abs, content, options.validate);
    return { path: rel, status, sha256: sha256(content) };
  } catch (err) {
    throw new VaultDocError('invalid', `Save rolled back: ${err instanceof Error ? err.message : String(err)}`);
  }
}

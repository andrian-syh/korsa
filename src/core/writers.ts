// Who last wrote each vault file on this device. Memory names its authors in its own lines, and this
// names them for the other files.

import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeLf } from './frontmatter.js';
import { atomicWriteFileSync, sha256 } from './fs-atomic.js';
import { vaultHistoryDir, type HistoryContext } from './history.js';
import { isTextFile } from './plane-a.js';
import { withVaultLock } from './vault-lock.js';

interface Writer {
  /** `<agent>:<device>`, or `sync:<provider>`. */
  by: string;
  at: string;
  /** Hash of what was written, or '' for a delete. */
  sha256: string;
}

/** The text of a file with LF, or null when it cannot be read as text without a loss. */
export const textOf = (relPath: string, content: Buffer): string | null =>
  (isTextFile(relPath, content) && isUtf8(content) ? normalizeLf(content.toString('utf8')) : null);

/** Hash of what a file says. Line ends that Git or an editor converts do not count. */
export const contentHash = (relPath: string, content: Buffer): string => sha256(textOf(relPath, content) ?? content);

const writersFile = (ctx: HistoryContext) => path.join(vaultHistoryDir(ctx), 'writers.json');

function load(ctx: HistoryContext): Record<string, Writer> {
  try {
    return JSON.parse(fs.readFileSync(writersFile(ctx), 'utf8')) as Record<string, Writer>;
  } catch {
    // None yet, or a damaged file. The names come back with the next writes.
    return {};
  }
}

/** Remembers who wrote or removed files. Call it after the write. It never fails, because the write is already done. */
export function noteWriter(ctx: HistoryContext, by: string | undefined, files: ReadonlyArray<{ relPath: string; content: Buffer | null }>): void {
  if (!by || files.length === 0) return;
  const at = new Date().toISOString();
  try {
    withVaultLock(ctx.vaultDir, () => {
      const writers = load(ctx);
      for (const { relPath, content } of files) writers[relPath] = { by, at, sha256: content ? contentHash(relPath, content) : '' };
      atomicWriteFileSync(writersFile(ctx), `${JSON.stringify(writers)}\n`, 0o600);
    });
  } catch {
    // The list of changes then shows no name for these files.
  }
}

/** Finds the writer of a file by its hash. Another hash means that something other than korsa came later. */
export function writerLookup(ctx: HistoryContext): (relPath: string, hash: string) => Writer | undefined {
  const writers = load(ctx);
  return (relPath, hash) => (Object.hasOwn(writers, relPath) && writers[relPath].sha256 === hash ? writers[relPath] : undefined);
}

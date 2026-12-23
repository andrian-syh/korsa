import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sleepSync } from './fs-atomic.js';

/** Lies in the vault itself, because processes with another home or temp folder must still meet. No sync reads it. */
export const VAULT_LOCK_FILE = '.korsa.lock';
/** A section takes milliseconds, so an older lock was left by a crash. */
const STALE_MS = 20_000;
const WAIT_MS = 30_000;
/** Windows reports these while another process is deleting the file. */
const BUSY_CODES = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);

const held = new Set<string>();

/** Content of a lock file, or null when it is gone. */
export function readToken(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    // Its owner has just released it.
    return null;
  }
}

/**
 * Removes a lock left by a crash, if it still holds `content`. Moving it aside first shows what was really
 * removed, so two processes that both found it stale cannot both go on.
 */
export function removeStaleLock(file: string, content: string | null): void {
  const aside = `${file}.${crypto.randomUUID()}`;
  try {
    fs.renameSync(file, aside);
  } catch {
    // Someone else removed it first.
    return;
  }
  if (readToken(aside) === content) fs.rmSync(aside, { force: true });
  else fs.renameSync(aside, file);
}

function isStale(file: string): boolean {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat !== undefined && Math.abs(Date.now() - stat.mtimeMs) > STALE_MS;
}

/**
 * Runs a read-then-write on vault files while no other process does the same. Without it, a fact that one
 * process appends is lost when another writes back the file it read before.
 * `section` must do its work synchronously. An async function holds the lock up to its first `await`.
 */
export function withVaultLock<T>(vaultDir: string, section: () => T): T {
  const file = path.join(path.resolve(vaultDir), VAULT_LOCK_FILE);
  if (held.has(file)) return section();
  const token = crypto.randomUUID();
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(file, token, { flag: 'wx' });
      break;
    } catch (err) {
      if (!BUSY_CODES.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      if (Date.now() > deadline) throw new Error(`Another process is writing to this vault, so nothing was saved. Try again, or delete "${file}" when no korsa is running (${(err as Error).message})`);
      const other = readToken(file);
      if (isStale(file)) removeStaleLock(file, other);
      sleepSync(5 + Math.random() * 20);
    }
  }
  held.add(file);
  try {
    return section();
  } finally {
    held.delete(file);
    if (readToken(file) === token) fs.rmSync(file, { force: true });
  }
}

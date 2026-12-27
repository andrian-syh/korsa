import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sleepSync } from './fs-atomic.js';

/** Lies in the vault itself, because processes with another home or temp folder must still meet. No sync reads it. */
export const VAULT_LOCK_FILE = '.korsa.lock';
/** Age at which a lock counts as left by a crash when nobody can tell whether its owner still runs, such as one from another computer. */
const STALE_MS = 20_000;
/** After a crash, the process number can belong to another program, so even a lock with a running owner ends. */
const EXPIRES_MS = 120_000;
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

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether the process that wrote this lock still runs, or null when this computer cannot know. */
function isOwnerAlive(token: string | null): boolean | null {
  try {
    const { host, platform, pid } = JSON.parse(token ?? '') as { host?: string; platform?: string; pid?: number };
    // Linux inside Windows has the same name and process numbers of its own.
    return host === os.hostname() && platform === process.platform && typeof pid === 'number' ? isProcessAlive(pid) : null;
  } catch {
    // Empty until its owner has written it, or from an earlier korsa.
    return null;
  }
}

function isStale(file: string, token: string | null): boolean {
  const alive = isOwnerAlive(token);
  if (alive === false) return true;
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(file, { throwIfNoEntry: false });
  } catch (err) {
    // Early Node.js 22 versions report a file that Windows is deleting this way. Its owner has just released it.
    if (BUSY_CODES.has((err as NodeJS.ErrnoException).code ?? '')) return false;
    throw err;
  }
  // A slow write must keep its lock: whoever took it over would lose one of the two changes.
  return stat !== undefined && Math.abs(Date.now() - stat.mtimeMs) > (alive ? EXPIRES_MS : STALE_MS);
}

/**
 * Runs a read-then-write on vault files while no other process does the same. Without it, a fact that one
 * process appends is lost when another writes back the file it read before.
 * `section` must do its work synchronously. An async function holds the lock up to its first `await`.
 */
export function withVaultLock<T>(vaultDir: string, section: () => T): T {
  const file = path.join(path.resolve(vaultDir), VAULT_LOCK_FILE);
  if (held.has(file)) return section();
  const token = JSON.stringify({ host: os.hostname(), platform: process.platform, pid: process.pid, id: crypto.randomUUID() });
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(file, token, { flag: 'wx' });
      break;
    } catch (err) {
      if (!BUSY_CODES.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      if (Date.now() > deadline) throw new Error(`Another process is writing to this vault, so nothing was saved. Try again, or delete "${file}" when no korsa is running (${(err as Error).message})`);
      const other = readToken(file);
      if (isStale(file, other)) removeStaleLock(file, other);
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

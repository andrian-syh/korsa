// State that every sync provider shares: one lock for each vault, one queue of conflicts, and the outcome
// of the last run. All of it belongs to this device.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, sha256 } from '../core/fs-atomic.js';
import { resolveInside, resolvePlaneBPaths } from '../core/paths.js';
import { compareAscii } from '../core/sort.js';
import type { SyncProviderId } from '../core/types.js';
import { isProcessAlive, readToken, removeStaleLock } from '../core/vault-lock.js';

/** A failure a person can act on. The code is stable, and the message says what to do. */
export class SyncError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SyncError';
  }
}

export interface ConflictRecord {
  id: string;
  provider: SyncProviderId;
  vaultId: string;
  relPath: string;
  detectedAt: string;
  reason: string;
  localSha256: string;
  remoteSha256: string;
  /** The remote version: a Drive file, or a Git blob. */
  remoteId: string;
  /** Copy of the remote version. The file is missing when the other side deleted it. */
  remoteCopyPath: string;
}

export interface ProviderStatus {
  lastSyncedAt?: string;
  lastError?: { code: string; message: string; at: string };
  /** Git blobs a person rejected in favor of the local file, by path. */
  rejected?: Record<string, string>;
  /** Hash of the korsa.yaml that this provider last had, by vault folder, because a copy of the vault shares this file. */
  settings?: Record<string, string>;
}

/** What a provider still has to send from this device, and what it never sends and why. */
export interface OpenFiles {
  waiting: string[];
  left: { relPath: string; reason: 'ignored' | 'too-large' }[];
}

type StatusFile = Partial<Record<SyncProviderId, ProviderStatus>>;

const planeB = (homeDir?: string) => resolvePlaneBPaths({ homeDir });
const conflictRoot = (vaultId: string, homeDir?: string) => path.join(planeB(homeDir).conflictsDir, vaultId);
const conflictsIndexPath = (vaultId: string, homeDir?: string) => path.join(conflictRoot(vaultId, homeDir), 'index.json');
const statusPath = (vaultId: string, homeDir?: string) => path.join(planeB(homeDir).stateDir, `sync-status-${vaultId}.json`);

function readJson(file: string): unknown {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function loadConflicts(vaultId: string, homeDir?: string): ConflictRecord[] {
  const parsed = readJson(conflictsIndexPath(vaultId, homeDir));
  return Array.isArray(parsed) ? (parsed as ConflictRecord[]) : [];
}

/** Replaces the conflicts of one provider and leaves those of the others. */
export function saveConflicts(vaultId: string, provider: SyncProviderId, conflicts: readonly ConflictRecord[], homeDir?: string): void {
  const others = loadConflicts(vaultId, homeDir).filter((c) => c.provider !== provider);
  const all = [...others, ...conflicts].sort((a, b) => compareAscii(a.relPath, b.relPath));
  atomicWriteFileSync(conflictsIndexPath(vaultId, homeDir), `${JSON.stringify(all, null, 2)}\n`);
}

/** Keeps the remote version beside the vault until a person decides. `remote` is null when it was deleted. */
export function recordConflict(options: Omit<ConflictRecord, 'id' | 'detectedAt' | 'remoteCopyPath' | 'remoteSha256'> & {
  existing?: ConflictRecord;
  remote: Buffer | null;
  homeDir?: string;
}): ConflictRecord {
  const { existing, remote, homeDir, ...record } = options;
  const id = existing?.id ?? `${Date.now().toString(36)}-${sha256(record.relPath).slice(0, 6)}`;
  const remoteCopyPath = resolveInside(path.join(conflictRoot(record.vaultId, homeDir), id), record.relPath, 'Conflict remote copy');
  if (remote) atomicWriteFileSync(remoteCopyPath, remote);
  else fs.rmSync(remoteCopyPath, { force: true });
  return { ...record, id, detectedAt: existing?.detectedAt ?? new Date().toISOString(), remoteCopyPath, remoteSha256: remote ? sha256(remote) : '' };
}

export function dropConflict(conflict: ConflictRecord, homeDir?: string): void {
  const { vaultId, provider, relPath } = conflict;
  saveConflicts(vaultId, provider, loadConflicts(vaultId, homeDir).filter((c) => c.provider === provider && c.relPath !== relPath), homeDir);
  fs.rmSync(path.join(conflictRoot(vaultId, homeDir), conflict.id), { recursive: true, force: true });
}

export function loadSyncStatus(vaultId: string, homeDir?: string): StatusFile {
  const parsed = readJson(statusPath(vaultId, homeDir));
  return parsed && typeof parsed === 'object' ? (parsed as StatusFile) : {};
}

export function updateSyncStatus(vaultId: string, provider: SyncProviderId, change: ProviderStatus, homeDir?: string): void {
  const all = loadSyncStatus(vaultId, homeDir);
  atomicWriteFileSync(statusPath(vaultId, homeDir), `${JSON.stringify({ ...all, [provider]: { ...all[provider], ...change } }, null, 2)}\n`);
}

const HEARTBEAT_MS = 60_000;
/** A crash can leave a lock whose process number now belongs to another program, so an old lock counts as free. */
const LOCK_EXPIRES_MS = 10 * HEARTBEAT_MS;
const UNNAMED_LOCK_MS = 10_000;

const syncLockPath = (vaultId: string, homeDir?: string) => path.join(planeB(homeDir).stateDir, `sync-${vaultId}.lock`);

/** Whether the process that wrote this lock may still be syncing. */
function isHeld(lockPath: string): boolean {
  const holder = readJson(lockPath) as { pid?: number } | null;
  const age = Math.abs(Date.now() - (fs.statSync(lockPath, { throwIfNoEntry: false })?.mtimeMs ?? 0));
  // A new lock is empty until its owner has written its name.
  return age < (holder?.pid ? LOCK_EXPIRES_MS : UNNAMED_LOCK_MS) && (!holder?.pid || isProcessAlive(holder.pid));
}

/** Whether any process on this device syncs the vault now, such as a command in a terminal. */
export const isSyncLocked = (vaultId: string, homeDir?: string): boolean => isHeld(syncLockPath(vaultId, homeDir));

/** One sync at a time for each vault, across processes and providers. */
export function acquireSyncLock(vaultId: string, homeDir?: string): () => void {
  const lockPath = syncLockPath(vaultId, homeDir);
  const busy = () => new SyncError('busy', `Another Korsa sync process is already running for vault "${vaultId}" (${lockPath})`);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const own = JSON.stringify({ pid: process.pid, id: crypto.randomUUID() });
  const create = () => {
    try {
      fs.writeFileSync(lockPath, own, { flag: 'wx' });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      return false;
    }
  };
  if (!create()) {
    const content = readToken(lockPath);
    if (isHeld(lockPath)) throw busy();
    removeStaleLock(lockPath, content);
    if (!create()) throw busy();
  }
  const heartbeat = setInterval(() => {
    try {
      fs.utimesSync(lockPath, new Date(), new Date());
    } catch {
      // The lock is gone. The sync still checks each file before it writes.
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();
  return () => {
    clearInterval(heartbeat);
    // Another process may have taken over a lock that expired.
    if (fs.existsSync(lockPath) && fs.readFileSync(lockPath, 'utf8') === own) fs.rmSync(lockPath, { force: true });
  };
}

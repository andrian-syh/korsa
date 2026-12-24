// The sync providers behind one contract. A provider is one entry of PROVIDERS.

import fs from 'node:fs';
import path from 'node:path';
import { loadVaultConfig } from '../core/config.js';
import { atomicWriteFileSync, sha256 } from '../core/fs-atomic.js';
import { keepVersions } from '../core/history.js';
import { assertNoSymlinkEscape, resolveInside, validatePortableRelPath } from '../core/paths.js';
import { assertNoSecretsInBytes } from '../core/secrets.js';
import { changeSetting } from '../core/settings-store.js';
import { compareAscii } from '../core/sort.js';
import { ownsVaultPath, planSync } from '../core/sync-plan.js';
import type { KorsaVaultConfig, SyncProviderId } from '../core/types.js';
import { removeVaultFile } from '../core/vault-doc.js';
import { withVaultLock } from '../core/vault-lock.js';
import { GoogleDriveClient } from './gdrive-api.js';
import { openForDrive, resolveDriveConflict, syncVaultWithGoogleDrive } from './gdrive-engine.js';
import { getValidAccessToken, loadStoredDriveAuth, scopeForDriveSpace, type OAuthFetchLike } from './gdrive-oauth.js';
import { checkGit, openForGit, syncWithGit } from './git-engine.js';
import { acquireSyncLock, dropConflict, isSyncLocked, loadConflicts, loadSyncStatus, SyncError, updateSyncStatus, type ConflictRecord, type OpenFiles } from './sync-store.js';

export interface SyncContext {
  vaultDir: string;
  homeDir?: string;
  device: string;
  dryRun?: boolean;
  /** Commit message of the Git provider. */
  message?: string;
  /** Replaces the network of Google Drive in tests. */
  fetchImpl?: OAuthFetchLike;
}

export interface SyncReport {
  sent: string[];
  received: string[];
  merged: string[];
  conflicts: ConflictRecord[];
}

interface SyncProvider {
  /** Proves that a sync could run now, over the network, and changes nothing. */
  check: (ctx: SyncContext, config: KorsaVaultConfig) => Promise<unknown>;
  sync: (ctx: SyncContext) => Promise<SyncReport>;
  /** Compares the files here with the last sync, without asking the network. */
  open: (ctx: SyncContext, config: KorsaVaultConfig) => OpenFiles | Promise<OpenFiles>;
  resolve: (ctx: SyncContext, conflict: ConflictRecord, keep: 'local' | 'remote') => Promise<unknown>;
}

function driveClient(ctx: SyncContext, config: KorsaVaultConfig): GoogleDriveClient {
  const { homeDir, fetchImpl } = ctx;
  const { space } = config.storage.providers.gdrive;
  const auth = loadStoredDriveAuth(homeDir);
  if (!auth) throw new SyncError('signed-out', 'Not signed in to Google Drive. Sign in on the Sync page, or run "korsa cloud login"');
  if (!auth.scope.split(' ').includes(scopeForDriveSpace(space))) {
    throw new SyncError('signed-out', 'The Google sign-in does not cover the chosen storage space. Sign in again');
  }
  return new GoogleDriveClient({
    space,
    fetchImpl,
    getAccessToken: async (forceRefresh) => (await getValidAccessToken({ homeDir, forceRefresh, fetchImpl })).accessToken,
  });
}

const PROVIDERS: Record<SyncProviderId, SyncProvider> = {
  gdrive: {
    check: (ctx, config) => driveClient(ctx, config).getStartPageToken(),
    sync: async (ctx) => {
      const r = await syncVaultWithGoogleDrive({ ...ctx, client: driveClient(ctx, loadVaultConfig(ctx.vaultDir)) });
      return { sent: [...r.uploaded, ...r.trashedRemote], received: [...r.downloaded, ...r.trashedLocal], merged: r.autoMerged, conflicts: r.conflicts };
    },
    open: ({ vaultDir, homeDir }, config) => openForDrive(vaultDir, config, homeDir),
    resolve: ({ vaultDir, homeDir }, { relPath }, keep) => resolveDriveConflict({ vaultDir, homeDir, relPath, keep }),
  },
  git: {
    check: (ctx, config) => checkGit(ctx.vaultDir, config),
    sync: (ctx) => syncWithGit(ctx),
    open: ({ vaultDir }, config) => openForGit(vaultDir, config),
    resolve: async (ctx, conflict, keep) => {
      const unlock = acquireSyncLock(conflict.vaultId, ctx.homeDir);
      try {
        if (keep === 'remote') takeRemote(ctx, conflict);
        else {
          const rejected = { ...loadSyncStatus(conflict.vaultId, ctx.homeDir).git?.rejected, [conflict.relPath]: conflict.remoteId };
          updateSyncStatus(conflict.vaultId, 'git', { rejected }, ctx.homeDir);
        }
        dropConflict(conflict, ctx.homeDir);
      } finally {
        unlock();
      }
    },
  },
};

/** Puts the remote version in the vault. The next sync commits it, which settles the merge. */
function takeRemote(ctx: SyncContext, { relPath, remoteCopyPath, remoteSha256 }: ConflictRecord): void {
  const abs = resolveInside(ctx.vaultDir, validatePortableRelPath(relPath), 'Conflict target');
  assertNoSymlinkEscape(ctx.vaultDir, abs, 'Conflict target');
  const remote = remoteSha256 ? fs.readFileSync(remoteCopyPath) : null;
  if (remote) assertNoSecretsInBytes(remote, relPath);
  if (remote && sha256(remote) !== remoteSha256) throw new SyncError('failed', `The kept copy of "${relPath}" is damaged. Sync again to get a new one`);
  withVaultLock(ctx.vaultDir, () => {
    if (fs.existsSync(abs)) keepVersions({ vaultDir: ctx.vaultDir, homeDir: ctx.homeDir }, [{ relPath, content: fs.readFileSync(abs) }]);
    if (remote) atomicWriteFileSync(abs, remote);
    else removeVaultFile(ctx.vaultDir, abs);
  });
}

const describe = (err: unknown) => ({
  code: err instanceof SyncError ? err.code : isNetworkError(err) ? 'offline' : 'failed',
  message: err instanceof Error ? err.message : String(err),
});

function isNetworkError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || (err.name === 'TypeError' && err.message === 'fetch failed'));
}

export interface ProviderRun {
  provider: SyncProviderId;
  report?: SyncReport;
  error?: { code: string; message: string };
}

/** Vaults this process syncs now. The lock is free for a moment between two providers, and this is not. */
const syncing = new Set<string>();

export const isSyncing = ({ vaultDir, homeDir }: SyncContext): boolean =>
  syncing.has(path.resolve(vaultDir)) || isSyncLocked(loadVaultConfig(vaultDir).vault.id, homeDir);

export interface FileSync {
  /** Files that wait for the next sync, by provider. Null when they cannot be read, such as in a broken repository. */
  waiting: Partial<Record<SyncProviderId, { relPath: string; deleted: boolean }[] | null>>;
  /** Files that no sync sends. */
  left: OpenFiles['left'];
  /** First parts of the paths that each provider syncs, such as "core" or "korsa.yaml". */
  owned: Partial<Record<SyncProviderId, string[]>>;
  conflicts: string[];
}

/** What a sync still has to do for each file. A provider that is off is left out. */
export async function describeFiles(ctx: SyncContext): Promise<FileSync> {
  const config = loadVaultConfig(ctx.vaultDir);
  const conflicts = loadConflicts(config.vault.id, ctx.homeDir).map((c) => c.relPath);
  const plan = planSync(config.storage);
  const left: OpenFiles['left'] = [];
  const lists = await Promise.all(plan.active.map(async (provider) => {
    try {
      const open = await PROVIDERS[provider].open(ctx, config);
      left.push(...open.left);
      const files = open.waiting.filter((p) => !conflicts.includes(p)).sort(compareAscii);
      return [provider, files.map((relPath) => ({ relPath, deleted: !fs.existsSync(path.join(ctx.vaultDir, relPath)) }))];
    } catch {
      return [provider, null];
    }
  }));
  const owned = plan.active.map((provider) => [provider, [...plan.folders[provider], 'korsa.yaml'].filter((p) => ownsVaultPath(plan, provider, p))]);
  left.sort((a, b) => compareAscii(a.relPath, b.relPath));
  return { waiting: Object.fromEntries(lists), left, owned: Object.fromEntries(owned), conflicts };
}

/** Syncs every provider that is on, or one of them. A provider that fails pauses its own folders and no others. */
export async function syncProviders(ctx: SyncContext, only?: SyncProviderId): Promise<ProviderRun[]> {
  const config = loadVaultConfig(ctx.vaultDir);
  const { active } = planSync(config.storage);
  if (active.length === 0) throw new SyncError('off', 'Sync is off. Turn on a provider on the Sync page, or with "korsa setup --sync gdrive,git"');
  const providers = only ? [only] : active;
  const key = path.resolve(ctx.vaultDir);
  if (syncing.has(key)) return providers.map((provider) => ({ provider, error: { code: 'busy', message: 'A sync of this vault is already running' } }));
  syncing.add(key);
  try {
    return await runProviders(ctx, config.vault.id, providers);
  } finally {
    syncing.delete(key);
  }
}

async function runProviders(ctx: SyncContext, vaultId: string, providers: readonly SyncProviderId[]): Promise<ProviderRun[]> {
  const runs: ProviderRun[] = [];
  for (const provider of providers) {
    const at = new Date().toISOString();
    try {
      const report = await PROVIDERS[provider].sync(ctx);
      if (!ctx.dryRun) updateSyncStatus(vaultId, provider, { lastSyncedAt: at, lastError: undefined }, ctx.homeDir);
      runs.push({ provider, report });
    } catch (err) {
      const error = describe(err);
      // A second run that finds the first still busy says nothing about the provider.
      if (!ctx.dryRun && error.code !== 'busy') updateSyncStatus(vaultId, provider, { lastError: { ...error, at } }, ctx.homeDir);
      runs.push({ provider, error });
    }
  }
  return runs;
}

/** Throws a SyncError with the reason when the provider could not sync now. */
export async function checkProvider(ctx: SyncContext, provider: SyncProviderId): Promise<void> {
  try {
    await PROVIDERS[provider].check(ctx, loadVaultConfig(ctx.vaultDir));
  } catch (err) {
    const { code, message } = describe(err);
    throw new SyncError(code, message);
  }
}

/** Turns a provider on only after a connection test, so a sync never starts out broken. */
export async function enableProvider(ctx: SyncContext, provider: SyncProviderId, enabled: boolean): Promise<void> {
  if (enabled) await checkProvider(ctx, provider);
  changeSetting(ctx, `storage.providers.${provider}.enabled`, enabled);
  updateSyncStatus(loadVaultConfig(ctx.vaultDir).vault.id, provider, { lastError: undefined }, ctx.homeDir);
}

export async function resolveConflict(ctx: SyncContext, relPath: string, keep: 'local' | 'remote'): Promise<{ relPath: string; kept: 'local' | 'remote'; provider: SyncProviderId }> {
  const { vault } = loadVaultConfig(ctx.vaultDir);
  const rel = validatePortableRelPath(relPath);
  const conflict = loadConflicts(vault.id, ctx.homeDir).find((c) => c.relPath === rel);
  if (!conflict) throw new Error(`No queued conflict found for "${rel}"`);
  await PROVIDERS[conflict.provider].resolve({ ...ctx, vaultDir: path.resolve(ctx.vaultDir) }, conflict, keep);
  return { relPath: rel, kept: keep, provider: conflict.provider };
}

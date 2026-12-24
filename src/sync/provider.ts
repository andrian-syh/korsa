// The sync providers behind one contract. A provider is one entry of PROVIDERS.

import fs from 'node:fs';
import path from 'node:path';
import { loadVaultConfig } from '../core/config.js';
import { atomicWriteFileSync, sha256 } from '../core/fs-atomic.js';
import { keepVersions } from '../core/history.js';
import { assertNoSymlinkEscape, resolveInside, validatePortableRelPath } from '../core/paths.js';
import { assertNoSecretsInBytes } from '../core/secrets.js';
import { changeSetting } from '../core/settings-store.js';
import { planSync } from '../core/sync-plan.js';
import type { KorsaVaultConfig, SyncProviderId } from '../core/types.js';
import { removeVaultFile } from '../core/vault-doc.js';
import { withVaultLock } from '../core/vault-lock.js';
import { GoogleDriveClient } from './gdrive-api.js';
import { resolveDriveConflict, syncVaultWithGoogleDrive } from './gdrive-engine.js';
import { getValidAccessToken, loadStoredDriveAuth, scopeForDriveSpace, type OAuthFetchLike } from './gdrive-oauth.js';
import { checkGit, syncWithGit } from './git-engine.js';
import { acquireSyncLock, dropConflict, loadConflicts, loadSyncStatus, SyncError, updateSyncStatus, type ConflictRecord } from './sync-store.js';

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
    resolve: ({ vaultDir, homeDir }, { relPath }, keep) => resolveDriveConflict({ vaultDir, homeDir, relPath, keep }),
  },
  git: {
    check: (ctx, config) => checkGit(ctx.vaultDir, config),
    sync: (ctx) => syncWithGit(ctx),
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

/** Syncs every provider that is on, or one of them. A provider that fails pauses its own folders and no others. */
export async function syncProviders(ctx: SyncContext, only?: SyncProviderId): Promise<ProviderRun[]> {
  const config = loadVaultConfig(ctx.vaultDir);
  const { active } = planSync(config.storage);
  if (active.length === 0) throw new SyncError('off', 'Sync is off. Turn on a provider on the Sync page, or with "korsa setup --sync gdrive,git"');
  const runs: ProviderRun[] = [];
  for (const provider of only ? [only] : active) {
    const at = new Date().toISOString();
    try {
      const report = await PROVIDERS[provider].sync(ctx);
      if (!ctx.dryRun) updateSyncStatus(config.vault.id, provider, { lastSyncedAt: at, lastError: undefined }, ctx.homeDir);
      runs.push({ provider, report });
    } catch (err) {
      const error = describe(err);
      // A second run that finds the first still busy says nothing about the provider.
      if (!ctx.dryRun && error.code !== 'busy') updateSyncStatus(config.vault.id, provider, { lastError: { ...error, at } }, ctx.homeDir);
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

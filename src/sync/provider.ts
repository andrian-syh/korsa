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
import { ownsVaultPath, planSync, settingsOnly, SYNC_PROVIDER_IDS, type SyncPlan } from '../core/sync-plan.js';
import type { KorsaVaultConfig, SyncProviderId } from '../core/types.js';
import { removeVaultFile } from '../core/vault-doc.js';
import { withVaultLock } from '../core/vault-lock.js';
import { noteWriter } from '../core/writers.js';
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
  /** `plan` replaces the one that the settings of the vault give. */
  sync: (ctx: SyncContext, plan?: SyncPlan) => Promise<SyncReport>;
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
    sync: async (ctx, plan) => {
      const r = await syncVaultWithGoogleDrive({ ...ctx, plan, client: driveClient(ctx, loadVaultConfig(ctx.vaultDir)) });
      return { sent: [...r.uploaded, ...r.trashedRemote], received: [...r.downloaded, ...r.trashedLocal], merged: r.autoMerged, conflicts: r.conflicts };
    },
    open: ({ vaultDir, homeDir }, config) => openForDrive(vaultDir, config, homeDir),
    resolve: ({ vaultDir, homeDir }, { relPath }, keep) => resolveDriveConflict({ vaultDir, homeDir, relPath, keep }),
  },
  git: {
    check: (ctx, config) => checkGit(ctx.vaultDir, config),
    sync: (ctx, plan) => syncWithGit({ ...ctx, plan }),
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
    // The provider before this one can have brought settings that turn it off.
    if (runs.length > 0 && !planSync(loadVaultConfig(ctx.vaultDir).storage).active.includes(provider)) continue;
    const at = new Date().toISOString();
    const ownsSettings = !ctx.dryRun && planSync(loadVaultConfig(ctx.vaultDir).storage).settings === provider;
    try {
      const report = await PROVIDERS[provider].sync(ctx);
      if (!ctx.dryRun) updateSyncStatus(vaultId, provider, { lastSyncedAt: at, lastError: undefined }, ctx.homeDir);
      if (!ctx.dryRun) {
        const arrived = [...report.received, ...report.merged].map((relPath) => ({ relPath, abs: path.join(ctx.vaultDir, relPath) }));
        noteWriter({ vaultDir: ctx.vaultDir, homeDir: ctx.homeDir }, `sync:${provider}`, arrived.map(({ relPath, abs }) => ({ relPath, content: fs.existsSync(abs) ? fs.readFileSync(abs) : null })));
      }
      if (ownsSettings && report.conflicts.length === 0) noteSettings(ctx, vaultId, provider, settingsSha(ctx));
      runs.push({ provider, report });
    } catch (err) {
      const error = describe(err);
      if (ownsSettings && error.code === ALL_BUT_LARGE) noteSettings(ctx, vaultId, provider, settingsSha(ctx));
      // A second run that finds the first still busy says nothing about the provider.
      if (!ctx.dryRun && error.code !== 'busy') updateSyncStatus(vaultId, provider, { lastError: { ...error, at } }, ctx.homeDir);
      runs.push({ provider, error });
    }
  }
  if (!ctx.dryRun) await handOverSettings(ctx, vaultId, runs);
  return runs;
}

const settingsSha = ({ vaultDir }: SyncContext): string => sha256(fs.readFileSync(path.join(vaultDir, 'korsa.yaml'), 'utf8'));

/** Remembers which korsa.yaml a provider has from this vault folder, or forgets it. */
function noteSettings(ctx: SyncContext, vaultId: string, provider: SyncProviderId, sha: string | undefined): void {
  const settings = { ...loadSyncStatus(vaultId, ctx.homeDir)[provider]?.settings, [path.resolve(ctx.vaultDir)]: sha };
  updateSyncStatus(vaultId, provider, { settings: JSON.parse(JSON.stringify(settings)) as Record<string, string> }, ctx.homeDir);
}

/** Code of a sync that left only files behind that are too large. */
const ALL_BUT_LARGE = 'too-large';
/** Codes of a provider that was taken away for good, and not only for a while. */
const GONE = ['signed-out', 'no-repo', 'no-remote', 'not-found'];

/**
 * Sends korsa.yaml once more to the provider that had it before. The other devices still look there, and
 * would otherwise never learn that a folder has a new owner.
 */
async function handOverSettings(ctx: SyncContext, vaultId: string, runs: ProviderRun[]): Promise<void> {
  const plan = planSync(loadVaultConfig(ctx.vaultDir).storage);
  const status = loadSyncStatus(vaultId, ctx.homeDir);
  const had = (provider: SyncProviderId) => status[provider]?.settings?.[path.resolve(ctx.vaultDir)];
  const current = settingsSha(ctx);
  // The new owner has to hold them first, or the other devices would move to a place that is still empty.
  if (!plan.settings || had(plan.settings) !== current) return;
  for (const provider of SYNC_PROVIDER_IDS) {
    if (provider === plan.settings || had(provider) === undefined) continue;
    const forget = () => noteSettings(ctx, vaultId, provider, undefined);
    if (had(provider) === current) {
      forget();
      continue;
    }
    const earlier = runs.find((r) => r.provider === provider);
    // An open conflict comes first: this short sync would settle the other files without asking.
    if ((earlier?.error && earlier.error.code !== ALL_BUT_LARGE) || loadConflicts(vaultId, ctx.homeDir).some((c) => c.provider === provider)) continue;
    try {
      const report = await PROVIDERS[provider].sync(ctx, settingsOnly(provider));
      if (report.conflicts.length === 0) forget();
      if (earlier?.report) for (const key of ['sent', 'received', 'merged'] as const) earlier.report[key].push(...report[key]);
      if (earlier?.report) earlier.report.conflicts.push(...report.conflicts);
      else runs.push({ provider, report });
    } catch (err) {
      const { code, message } = describe(err);
      if (!plan.active.includes(provider) && GONE.includes(code)) forget();
      if (code !== 'busy') runs.push({ provider, error: { code, message: `Devices that still sync here do not know the new sync settings. ${message}` } });
    }
  }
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

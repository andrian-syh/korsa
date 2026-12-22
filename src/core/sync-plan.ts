// Which sync provider owns which part of the vault. Local storage is always on and is not a provider.

import type { SyncProviderId, VaultStorageConfig, VaultTier } from './types.js';

export const VAULT_TIERS: readonly VaultTier[] = ['core', 'projects', 'shared', 'skills'];
export const SYNC_PROVIDER_IDS: readonly SyncProviderId[] = ['gdrive', 'git'];

export type SyncMode = 'local' | SyncProviderId | 'hybrid';

export interface SyncPlan {
  mode: SyncMode;
  active: SyncProviderId[];
  /** Folders of each provider. A provider that is off owns none, and no folder has two owners. */
  folders: Record<SyncProviderId, VaultTier[]>;
}

/**
 * Derives the mode from the providers that are on: none is local, one owns everything, and two or more
 * share the vault by folder. A folder assigned to a provider that is off goes to the first active one.
 */
export function planSync(storage: VaultStorageConfig): SyncPlan {
  const active = SYNC_PROVIDER_IDS.filter((id) => storage.providers[id].enabled);
  const folders: SyncPlan['folders'] = { gdrive: [], git: [] };
  if (active.length > 0) {
    for (const tier of VAULT_TIERS) {
      const wanted = storage.folders[tier];
      folders[active.includes(wanted) ? wanted : active[0]].push(tier);
    }
  }
  return { mode: active.length === 0 ? 'local' : active.length === 1 ? active[0] : 'hybrid', active, folders };
}

/** Whether `provider` owns a vault path. korsa.yaml follows core/, so it has one owner too. */
export function ownsVaultPath(plan: SyncPlan, provider: SyncProviderId, relPath: string): boolean {
  const top = relPath === 'korsa.yaml' ? 'core' : relPath.split('/')[0];
  return plan.folders[provider].includes(top as VaultTier);
}

import { loadVaultConfig } from '../core/config.js';
import { getSetting } from '../core/settings-store.js';
import { planSync } from '../core/sync-plan.js';
import type { SyncProviderId } from '../core/types.js';
import { syncProviders, type ProviderRun, type SyncContext } from './provider.js';
import { loadConflicts } from './sync-store.js';

const TICK_MS = 30_000;
const MAX_WAIT_MINUTES = 6 * 60;

/** Minutes until the next run. Each failure in a row doubles the wait, up to six hours. */
export const waitMinutes = (interval: number, failures: number) => Math.min(interval * 2 ** failures, Math.max(interval, MAX_WAIT_MINUTES));

/**
 * Syncs in the background while the dashboard runs, when the device setting asks for it. A provider with
 * conflicts waits until a person has decided them. `onChange` runs when a sync starts, and again with its result.
 */
export function startAutoSync(context: () => SyncContext, onChange: (run?: ProviderRun) => void, now = Date.now, tickMs = TICK_MS): { stop: () => void; tick: () => Promise<void> } {
  const state = new Map<SyncProviderId, { last: number; failures: number }>();
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const ctx = context();
      const interval = Number(getSetting({ vaultDir: ctx.vaultDir, homeDir: ctx.homeDir }, 'autoSyncMinutes').value ?? 0);
      if (!(interval > 0)) return;
      const { vault, storage } = loadVaultConfig(ctx.vaultDir);
      const blocked = new Set(loadConflicts(vault.id, ctx.homeDir).map((c) => c.provider));
      for (const provider of planSync(storage).active) {
        const { last, failures } = state.get(provider) ?? { last: -Infinity, failures: 0 };
        // A clock that was set back gives a negative time, which must not stop the schedule.
        const elapsed = now() - last;
        if (blocked.has(provider) || (elapsed >= 0 && elapsed < waitMinutes(interval, failures) * 60_000)) continue;
        const running = syncProviders(ctx, provider);
        onChange();
        const [run] = await running;
        // Someone else syncs this vault right now, which is no failure and leaves nothing to do.
        state.set(provider, { last: now(), failures: run.error?.code === 'busy' ? failures : run.error ? failures + 1 : 0 });
        onChange(run);
      }
    } catch {
      // The vault cannot be read right now. Overview shows why, and the next tick tries again.
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), tickMs);
  timer.unref();
  return { stop: () => clearInterval(timer), tick };
}

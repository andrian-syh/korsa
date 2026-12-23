import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { planSync } from '../core/sync-plan.js';
import { defaultDeviceSlug } from '../core/paths.js';
import { loadDriveSyncState } from '../sync/gdrive-engine.js';
import {
  loadStoredDriveAuth,
  loginWithDeviceFlow,
  loginWithLoopbackPkce,
  resolveOAuthClientCredentials,
  revokeDriveAuth,
  scopeForDriveSpace,
} from '../sync/gdrive-oauth.js';
import { resolveConflict, syncProviders, type ProviderRun } from '../sync/provider.js';
import { loadConflicts } from '../sync/sync-store.js';
import { boolFlag, stringFlag, type ParsedArgs } from './args.js';

function openBrowserBestEffort(url: string): void {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return;
    const safeUrl = parsed.toString();
    if (process.platform === 'win32') {
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [safeUrl], { stdio: 'ignore', detached: true }).unref();
    } else {
      spawn('xdg-open', [safeUrl], { stdio: 'ignore', detached: true }).unref();
    }
  } catch {
    // User can always copy the printed URL.
  }
}

const PROVIDER_NAMES = { gdrive: 'Google Drive', git: 'Git' } as const;

/** Prints the outcome of each provider. Exits 1 when one failed or left a conflict, so a script notices. */
export function printRuns(runs: readonly ProviderRun[], asJson: boolean): number {
  if (asJson) console.log(JSON.stringify(runs, null, 2));
  for (const { provider, report, error } of asJson ? [] : runs) {
    const name = PROVIDER_NAMES[provider];
    if (error) console.error(`${name}: ${error.message}`);
    if (!report) continue;
    console.log(`${name}: ${report.sent.length} sent, ${report.received.length} received, ${report.merged.length} merged, ${report.conflicts.length} conflict(s).`);
    for (const c of report.conflicts) console.warn(`CONFLICT ${c.relPath}: ${c.reason}. Run "korsa cloud resolve ${c.relPath} --keep local|remote".`);
  }
  return runs.some((r) => r.error || r.report?.conflicts.length) ? 1 : 0;
}

function resolveCloudContext(flags: Record<string, string | boolean>) {
  const homeDir = path.resolve(stringFlag(flags, 'home') ?? os.homedir());
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());
  const config = loadVaultConfig(vaultDir);
  const device = defaultDeviceSlug(stringFlag(flags, 'device-id'), machine.deviceId);
  return { homeDir, vaultDir, config, device };
}

export async function cmdCloud(args: ParsedArgs): Promise<number> {
  const sub = args.positional[0];
  const asJson = boolFlag(args.flags, 'json');

  if (!sub || sub === 'help') {
    console.log(
      [
        'Usage:',
        '  korsa cloud login [--device] [--client-id <id>] [--client-secret <secret>]',
        '  korsa cloud logout',
        '  korsa cloud status [--json]',
        '  korsa cloud sync [--dry-run] [--json]',
        '  korsa cloud conflicts [--json]',
        '  korsa cloud resolve <relPath> --keep local|remote',
      ].join('\n'),
    );
    return 0;
  }

  const { homeDir, vaultDir, config, device } = resolveCloudContext(args.flags);
  const space = config.storage.providers.gdrive.space;

  if (sub === 'login') {
    const stored = loadStoredDriveAuth(homeDir);
    const creds = resolveOAuthClientCredentials({
      clientId: stringFlag(args.flags, 'client-id'),
      clientSecret: stringFlag(args.flags, 'client-secret'),
      stored,
    });
    const scope = scopeForDriveSpace(space);

    const auth = boolFlag(args.flags, 'device')
      ? await loginWithDeviceFlow({
          clientId: creds.clientId,
          clientSecret: creds.clientSecret,
          scope,
          homeDir,
          onUserCode: (prompt) => {
            console.log(`Open ${prompt.verificationUrl} and enter code: ${prompt.userCode}`);
          },
        })
      : await loginWithLoopbackPkce({
          clientId: creds.clientId,
          clientSecret: creds.clientSecret,
          scope,
          homeDir,
          onAuthorizeUrl: (url) => {
            console.log(`Opening browser for Google Drive sign-in...\nIf it does not open, visit:\n${url}`);
            openBrowserBestEffort(url);
          },
        });

    if (asJson) {
      console.log(JSON.stringify({ ok: true, scope: auth.scope, space }, null, 2));
    } else {
      console.log(`Signed in to Google Drive (scope: ${auth.scope}, space: ${space}).`);
    }
    return 0;
  }

  if (sub === 'logout') {
    const removed = await revokeDriveAuth({ homeDir });
    if (asJson) console.log(JSON.stringify({ ok: true, removed }, null, 2));
    else console.log(removed ? 'Revoked and cleared Google Drive credentials.' : 'No stored Google Drive credentials found.');
    return 0;
  }

  if (sub === 'status') {
    const auth = loadStoredDriveAuth(homeDir);
    const state = loadDriveSyncState(config.vault.id, homeDir);
    const conflicts = loadConflicts(config.vault.id, homeDir);
    const status = {
      vaultId: config.vault.id,
      syncMode: planSync(config.storage).mode,
      space,
      signedIn: Boolean(auth),
      trackedFiles: Object.keys(state.files).length,
      lastSyncedAt: state.lastSyncedAt ?? null,
      conflicts: conflicts.length,
    };
    if (asJson) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(`Vault ${status.vaultId} (${status.syncMode}, space=${status.space})`);
      console.log(`  Signed in:     ${status.signedIn ? 'yes' : 'no (run "korsa cloud login")'}`);
      console.log(`  Tracked files: ${status.trackedFiles}`);
      console.log(`  Last synced:   ${status.lastSyncedAt ?? 'never'}`);
      console.log(`  Conflicts:     ${status.conflicts}`);
    }
    return 0;
  }

  if (sub === 'conflicts') {
    const conflicts = loadConflicts(config.vault.id, homeDir);
    if (asJson) {
      console.log(JSON.stringify({ vaultId: config.vault.id, conflicts }, null, 2));
    } else if (conflicts.length === 0) {
      console.log('No conflicts are waiting.');
    } else {
      for (const c of conflicts) {
        console.log(`- ${c.relPath} (${c.detectedAt}): ${c.reason}`);
        console.log(`  Resolve: korsa cloud resolve ${c.relPath} --keep local|remote`);
      }
    }
    return conflicts.length === 0 ? 0 : 1;
  }

  if (sub === 'sync') {
    return printRuns(await syncProviders({ vaultDir, homeDir, device, dryRun: boolFlag(args.flags, 'dry-run') }), asJson);
  }

  if (sub === 'resolve') {
    const relPath = args.positional[1];
    const keep = stringFlag(args.flags, 'keep');
    if (!relPath || (keep !== 'local' && keep !== 'remote')) {
      throw new Error('Usage: korsa cloud resolve <relPath> --keep local|remote');
    }
    const res = await resolveConflict({ vaultDir, homeDir, device }, relPath, keep);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Resolved conflict on "${res.relPath}" (kept ${res.kept}). The next sync passes it on.`);
    return 0;
  }

  throw new Error(`Unknown cloud subcommand "${sub}". Expected: login | logout | status | sync | conflicts | resolve`);
}

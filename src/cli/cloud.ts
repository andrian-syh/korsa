import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { planSync } from '../core/sync-plan.js';
import { defaultDeviceSlug } from '../core/paths.js';
import { GoogleDriveClient } from '../sync/gdrive-api.js';
import {
  loadConflicts,
  loadDriveSyncState,
  resolveDriveConflict,
  syncVaultWithGoogleDrive,
} from '../sync/gdrive-engine.js';
import {
  getValidAccessToken,
  loadStoredDriveAuth,
  loginWithDeviceFlow,
  loginWithLoopbackPkce,
  resolveOAuthClientCredentials,
  revokeDriveAuth,
  scopeForDriveSpace,
} from '../sync/gdrive-oauth.js';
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
      console.log('No Drive sync conflicts queued.');
    } else {
      for (const c of conflicts) {
        console.log(`- ${c.relPath} (${c.detectedAt}): ${c.reason}`);
        console.log(`  Resolve: korsa cloud resolve ${c.relPath} --keep local|remote`);
      }
    }
    return conflicts.length === 0 ? 0 : 1;
  }

  if (sub === 'sync') {
    const client = new GoogleDriveClient({
      space,
      getAccessToken: async (forceRefresh) => (await getValidAccessToken({ homeDir, forceRefresh })).accessToken,
    });
    const res = await syncVaultWithGoogleDrive({
      vaultDir,
      client,
      device,
      homeDir,
      dryRun: boolFlag(args.flags, 'dry-run'),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `Drive sync (${res.vaultId}${res.dryRun ? ', dry-run' : ''}): ` +
          `${res.uploaded.length} uploaded, ${res.downloaded.length} downloaded, ` +
          `${res.autoMerged.length} auto-merged, ${res.conflicts.length} conflict(s), ` +
          `${res.unchangedCount} unchanged.`,
      );
      for (const c of res.conflicts) {
        console.warn(`CONFLICT ${c.relPath}: ${c.reason}. Run "korsa cloud resolve ${c.relPath} --keep local|remote".`);
      }
    }
    return res.conflicts.length === 0 ? 0 : 1;
  }

  if (sub === 'resolve') {
    const relPath = args.positional[1];
    const keep = stringFlag(args.flags, 'keep');
    if (!relPath || (keep !== 'local' && keep !== 'remote')) {
      throw new Error('Usage: korsa cloud resolve <relPath> --keep local|remote');
    }
    const auth = loadStoredDriveAuth(homeDir);
    const client = auth
      ? new GoogleDriveClient({
          space,
          getAccessToken: async (forceRefresh) => (await getValidAccessToken({ homeDir, forceRefresh })).accessToken,
        })
      : undefined;
    const res = await resolveDriveConflict({
      vaultDir,
      relPath,
      keep,
      client,
      device,
      homeDir,
    });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Resolved conflict on "${res.relPath}" (kept ${res.kept}${res.syncedRemote ? ', uploaded to Drive' : ''}).`);
    return 0;
  }

  throw new Error(`Unknown cloud subcommand "${sub}". Expected: login | logout | status | sync | conflicts | resolve`);
}

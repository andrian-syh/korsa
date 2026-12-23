import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { autostartState, disableAutostart, enableAutostart, isTemporaryInstall } from '../core/autostart.js';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { defaultDeviceSlug, resolvePlaneBPaths, validateKebabSlug } from '../core/paths.js';
import { changeSetting } from '../core/settings-store.js';
import { planSync, SYNC_PROVIDER_IDS } from '../core/sync-plan.js';
import type { SyncProviderId } from '../core/types.js';
import { DEFAULT_UI_PORT } from '../ui/server.js';
import { boolFlag, csvFlag, stringFlag, type ParsedArgs } from './args.js';
import { warnUnlessReady } from './config.js';
import { connectHarnessMcp, type ConnectResult } from './connect.js';
import { parseProviders } from './init.js';

export interface SetupOptions {
  homeDir?: string;
  vaultDir?: string;
  deviceId?: string;
  author?: string;
  connectHarnesses?: string[];
  /** Sync providers to leave on in the default vault. Undefined keeps the current choice. */
  sync?: SyncProviderId[];
  yes?: boolean;
}

export interface SetupResult {
  configFile: string;
  deviceId: string;
  author: string;
  defaultVaultDir?: string;
  connected: ConnectResult[];
}

export async function runSetup(options: SetupOptions): Promise<SetupResult> {
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const existing = loadMachineConfig(homeDir);
  const defaultDevice = defaultDeviceSlug(options.deviceId, existing.deviceId);
  const defaultAuthor =
    options.author?.trim() ||
    existing.author?.trim() ||
    process.env.USER?.trim() ||
    process.env.USERNAME?.trim() ||
    'operator';
  const candidateVault = options.vaultDir
    ? path.resolve(options.vaultDir)
    : existing.defaultVaultDir
      ? path.resolve(existing.defaultVaultDir)
      : fs.existsSync(path.join(process.cwd(), 'korsa.yaml'))
        ? path.resolve(process.cwd())
        : undefined;

  let deviceId = defaultDevice;
  let author = defaultAuthor;
  let defaultVaultDir = candidateVault;
  let sync = options.sync;
  let autostart: boolean | undefined;

  const interactive = !options.yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (interactive) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const dIn = (await rl.question(`Device ID [${deviceId}]: `)).trim();
      if (dIn) deviceId = dIn;
      const aIn = (await rl.question(`Author [${author}]: `)).trim();
      if (aIn) author = aIn;
      const vIn = (await rl.question(`Default vault directory [${defaultVaultDir ?? 'none'}]: `)).trim();
      if (vIn && vIn.toLowerCase() !== 'none') defaultVaultDir = path.resolve(vIn);
      if (!sync && defaultVaultDir) {
        const current = planSync(loadVaultConfig(defaultVaultDir).storage).active.join(',') || 'none';
        const sIn = (await rl.question(`Sync with (gdrive, git, or none) [${current}]: `)).trim().toLowerCase();
        if (sIn) sync = parseProviders(sIn.split(',').map((s) => s.trim()).filter(Boolean));
      }
      if (defaultVaultDir && !isTemporaryInstall()) {
        const current = autostartState(homeDir).enabled ? 'yes' : 'no';
        const uIn = (await rl.question(`Start the dashboard when you log in (yes or no) [${current}]: `)).trim().toLowerCase();
        if (uIn) autostart = uIn.startsWith('y');
      }
    } finally {
      rl.close();
    }
  }

  deviceId = validateKebabSlug(defaultDeviceSlug(deviceId), 'deviceId');
  // Reads the vault first, so a mistyped folder never becomes the default of every later command.
  if (defaultVaultDir && defaultVaultDir !== existing.defaultVaultDir) loadVaultConfig(defaultVaultDir);
  const ctx = { vaultDir: defaultVaultDir ?? '', homeDir };
  changeSetting(ctx, 'deviceId', deviceId);
  changeSetting(ctx, 'author', author);
  if (defaultVaultDir) changeSetting(ctx, 'defaultVaultDir', defaultVaultDir);

  if (sync) {
    if (!defaultVaultDir) throw new Error('Cannot change sync without a vault directory. Pass --vault <dir>.');
    for (const id of SYNC_PROVIDER_IDS) {
      changeSetting(ctx, `storage.providers.${id}.enabled`, sync.includes(id));
      if (sync.includes(id)) await warnUnlessReady({ ...ctx, device: deviceId }, id);
    }
  }

  if (autostart && defaultVaultDir) {
    enableAutostart({ homeDir, vaultDir: defaultVaultDir, port: DEFAULT_UI_PORT, extraArgs: options.homeDir ? ['--home', homeDir] : [] });
  } else if (autostart === false) disableAutostart(homeDir);

  const connected: ConnectResult[] = [];
  const targets = options.connectHarnesses ?? [];
  if (targets.length > 0) {
    if (!defaultVaultDir) {
      throw new Error('Cannot connect MCP servers without a vault directory. Pass --vault <dir>.');
    }
    const vaultCfg = loadVaultConfig(defaultVaultDir);
    for (const harness of targets) {
      connected.push(
        connectHarnessMcp({
          harness,
          vaultDir: defaultVaultDir,
          project: vaultCfg.defaultProject,
          homeDir,
        }),
      );
    }
  }

  return {
    configFile: resolvePlaneBPaths({ homeDir }).configFile,
    deviceId,
    author,
    ...(defaultVaultDir ? { defaultVaultDir } : {}),
    connected,
  };
}

export async function cmdSetup(args: ParsedArgs): Promise<number> {
  const res = await runSetup({
    homeDir: stringFlag(args.flags, 'home'),
    vaultDir: stringFlag(args.flags, 'vault'),
    deviceId: stringFlag(args.flags, 'device-id'),
    author: stringFlag(args.flags, 'actor') ?? stringFlag(args.flags, 'by'),
    connectHarnesses: csvFlag(args.flags, 'connect'),
    sync: stringFlag(args.flags, 'sync') === undefined ? undefined : parseProviders(csvFlag(args.flags, 'sync')),
    yes: boolFlag(args.flags, 'yes'),
  });

  if (boolFlag(args.flags, 'json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`Saved machine config at ${res.configFile}`);
    console.log(`  deviceId: ${res.deviceId}`);
    console.log(`  author:   ${res.author}`);
    if (res.defaultVaultDir) console.log(`  vault:    ${res.defaultVaultDir}`);
    for (const c of res.connected) {
      console.log(`  connected ${c.harness} MCP -> ${c.configPath} (${c.status})`);
    }
  }
  return 0;
}

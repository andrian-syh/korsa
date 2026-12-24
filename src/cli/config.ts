import fs from 'node:fs';
import path from 'node:path';
import { loadMachineConfig } from '../core/config.js';
import { resolvePlaneAPaths } from '../core/paths.js';
import { changeSetting, getSetting, listSettings, type SettingState } from '../core/settings-store.js';
import { findSetting, parseSettingText, type SettingValue } from '../core/settings.js';
import { SYNC_PROVIDER_IDS } from '../core/sync-plan.js';
import type { SyncProviderId } from '../core/types.js';
import { checkProvider, type SyncContext } from '../sync/provider.js';
import { boolFlag, stringFlag, type ParsedArgs } from './args.js';

const USAGE = [
  'Usage:',
  '  korsa config list [--json]',
  '  korsa config get <key> [--json]',
  '  korsa config set <key> <value>',
  '  korsa config unset <key>',
].join('\n');

const show = (value: SettingValue | undefined): string =>
  value === undefined ? '(not set)' : Array.isArray(value) ? value.join(',') : String(value);

const toJson = ({ key, scope, description, value, isSet, default: fallback }: SettingState) =>
  ({ key, scope, description, value: value ?? null, default: fallback ?? null, isSet });

/** The setting is saved either way: a provider that is not ready pauses and changes nothing. */
export async function warnUnlessReady(ctx: SyncContext, provider: SyncProviderId): Promise<void> {
  await checkProvider(ctx, provider).catch((err: Error) => console.warn(`WARN: ${provider} cannot sync yet. ${err.message}`));
}

export async function cmdConfig(args: ParsedArgs): Promise<number> {
  const [sub, key, ...rest] = args.positional;
  const homeDir = stringFlag(args.flags, 'home');
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? loadMachineConfig(homeDir).defaultVaultDir ?? process.cwd());
  const ctx = { vaultDir, homeDir };
  const asJson = boolFlag(args.flags, 'json');

  if (!sub || sub === 'help') {
    console.log(USAGE);
    return 0;
  }
  const hasVault = fs.existsSync(resolvePlaneAPaths(vaultDir).vaultConfigFile);
  if (!hasVault && (sub === 'list' || (sub === 'get' && key && findSetting(key).scope === 'vault'))) {
    console.warn(`WARN: No korsa.yaml at "${vaultDir}", so the settings of a vault show their defaults. Pass --vault <dir> to read one.`);
  }
  if (sub === 'list') {
    const settings = listSettings(ctx);
    if (asJson) console.log(JSON.stringify(settings.map(toJson), null, 2));
    else for (const s of settings) console.log(`${s.key} = ${show(s.value)}${s.isSet ? '' : ' (default)'}\n    ${s.description}`);
    return 0;
  }
  if (!key) throw new Error(`korsa config ${sub} requires a <key>\n${USAGE}`);
  if (sub === 'get') {
    const setting = getSetting(ctx, key);
    console.log(asJson ? JSON.stringify(toJson(setting), null, 2) : show(setting.value));
    return 0;
  }
  if (sub === 'set') {
    if (rest.length !== 1) throw new Error('korsa config set requires one <value>. Quote a value that contains spaces.');
    const status = changeSetting(ctx, key, parseSettingText(findSetting(key), rest[0]));
    if (asJson) console.log(JSON.stringify(toJson(getSetting(ctx, key)), null, 2));
    else console.log(status === 'written' ? `${key} = ${show(getSetting(ctx, key).value)}` : `${key} is unchanged`);
    const provider = SYNC_PROVIDER_IDS.find((id) => key === `storage.providers.${id}.enabled`);
    if (provider && getSetting(ctx, key).value === true) await warnUnlessReady({ ...ctx, device: '' }, provider);
    return 0;
  }
  if (sub === 'unset') {
    changeSetting(ctx, key, undefined);
    const setting = getSetting(ctx, key);
    console.log(asJson ? JSON.stringify(toJson(setting), null, 2) : `${key} = ${show(setting.value)}`);
    return 0;
  }
  throw new Error(`Unknown config subcommand "${sub}". Expected: list | get | set | unset`);
}

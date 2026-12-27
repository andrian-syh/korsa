import fs from 'node:fs';
import YAML from 'yaml';
import { parseVaultConfig } from './config.js';
import { normalizeLf } from './frontmatter.js';
import { atomicWriteFileSync } from './fs-atomic.js';
import { resolvePlaneAPaths, resolvePlaneBPaths } from './paths.js';
import { assertNoSecrets } from './secrets.js';
import { assertValidSettings, findSetting, readPath, settingProblem, SETTINGS, type Setting, type SettingValue } from './settings.js';
import { withVaultLock } from './vault-lock.js';

export interface SettingsContext {
  vaultDir: string;
  homeDir?: string;
}

export interface SettingState extends Setting {
  value?: SettingValue;
  /** False when the value is the default because the file does not set it. */
  isSet: boolean;
}

function settingsFile(setting: Setting, ctx: SettingsContext): { file: string; label: string } {
  return setting.scope === 'vault'
    ? { file: resolvePlaneAPaths(ctx.vaultDir).vaultConfigFile, label: 'korsa.yaml' }
    : { file: resolvePlaneBPaths({ homeDir: ctx.homeDir }).configFile, label: 'config.yaml' };
}

function readDocument(file: string, label: string): YAML.Document {
  const doc = YAML.parseDocument(fs.existsSync(file) ? normalizeLf(fs.readFileSync(file, 'utf8')) : '');
  if (doc.errors.length > 0) throw new Error(`Invalid ${label}: ${doc.errors[0].message}`);
  return doc;
}

export function listSettings(ctx: SettingsContext): SettingState[] {
  const roots = new Map<string, unknown>();
  return SETTINGS.map((setting) => {
    const { file, label } = settingsFile(setting, ctx);
    if (!roots.has(file)) roots.set(file, readDocument(file, label).toJS());
    const stored = readPath(roots.get(file), setting.key) as SettingValue | null | undefined;
    const isSet = stored !== undefined && stored !== null;
    const value = isSet ? stored : setting.default;
    return { ...setting, ...(value === undefined ? {} : { value }), isSet };
  });
}

export function getSetting(ctx: SettingsContext, key: string): SettingState {
  findSetting(key);
  return listSettings(ctx).find((s) => s.key === key)!;
}

/** Dashboard preferences by key. A damaged or outdated value falls back to its default, so the page always opens. */
export function readUiPreferences(homeDir?: string): Record<string, string> {
  const ui = SETTINGS.filter((s) => s.key.startsWith('ui.'));
  let root: unknown;
  try {
    const { file, label } = settingsFile(ui[0], { vaultDir: '', homeDir });
    root = readDocument(file, label).toJS();
  } catch {
    root = undefined;
  }
  return Object.fromEntries(ui.map((s) => {
    const stored = readPath(root, s.key);
    return [s.key, String(settingProblem(s, stored) === null ? stored : s.default)];
  }));
}

/** Changes one setting, or restores its default with `undefined`. Comments in the file are kept. */
export function changeSetting(ctx: SettingsContext, key: string, value: SettingValue | undefined): 'written' | 'skipped' {
  const setting = findSetting(key);
  const { file, label } = settingsFile(setting, ctx);
  if (setting.scope === 'vault' && !fs.existsSync(file)) {
    throw new Error(`No korsa.yaml at "${ctx.vaultDir}". Pass --vault <dir> or run "korsa init" first.`);
  }
  const applyWrite = (): 'written' | 'skipped' => {
    const doc = readDocument(file, label);
    const parts = key.split('.');
    if (value === undefined) {
      doc.deleteIn(parts);
    } else {
      // An empty `budgets:` line parses as null, which cannot hold a child.
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i);
        const node = doc.getIn(parent, true);
        if (!YAML.isScalar(node) || node.value !== null) continue;
        const map = doc.createNode({});
        map.commentBefore = node.comment;
        doc.setIn(parent, map);
      }
      doc.setIn(parts, value);
      if (setting.scope === 'device' && doc.get('version') === undefined) doc.set('version', 1);
    }
    const rendered = `${doc.toString({ lineWidth: 0 }).trimEnd()}\n`;
    assertNoSecrets(rendered, label);
    if (setting.scope === 'vault') parseVaultConfig(rendered);
    else assertValidSettings(YAML.parse(rendered), 'device', label);
    return atomicWriteFileSync(file, rendered);
  };
  return setting.scope === 'vault' ? withVaultLock(ctx.vaultDir, applyWrite) : applyWrite();
}

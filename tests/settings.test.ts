import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { runSetup } from '../src/cli/setup.js';
import { defaultVaultConfig, loadMachineConfig, loadVaultConfig, parseVaultConfig } from '../src/core/config.js';
import { addTopicEntry, appendRecallLog, loadProjectMemory } from '../src/core/memory.js';
import { changeSetting, getSetting, listSettings, readUiPreferences } from '../src/core/settings-store.js';
import { findSetting, parseSettingText, readPath, SETTINGS } from '../src/core/settings.js';
import { ownsVaultPath, planSync, SYNC_PROVIDER_IDS, VAULT_TIERS } from '../src/core/sync-plan.js';

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vaultDir = path.join(root, 'vault');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  initVault({ vaultDir, project: 'demo' });
  return { vaultDir, homeDir, file: path.join(vaultDir, 'korsa.yaml') };
}

test('A new vault syncs with nothing and still stores memory', (t) => {
  const { vaultDir } = setup(t);
  assert.equal(planSync(loadVaultConfig(vaultDir).storage).mode, 'local');

  // Neither an invented switch nor missing folders can stop memory from being saved.
  fs.appendFileSync(path.join(vaultDir, 'korsa.yaml'), 'memory:\n  enabled: false\n');
  for (const dir of ['topics', 'recall', 'working', 'decisions']) {
    fs.rmSync(path.join(vaultDir, 'projects', 'demo', dir), { recursive: true, force: true });
  }
  const base = { vaultDir, project: 'demo' };
  addTopicEntry({ ...base, topic: 'auth', text: 'Tokens expire after 30 minutes.', actor: 'cli:test' });
  appendRecallLog({ ...base, device: 'box', harness: 'cli', kind: 'fact', topics: [], text: 'Checked the login flow.' });
  const memory = loadProjectMemory(vaultDir, 'demo');
  assert.equal(memory.topics.length, 1);
  assert.equal(memory.recall.length, 1);
});

test('The sync mode follows the providers that are on, and every path has at most one owner', () => {
  const plan = (sync: Array<'gdrive' | 'git'>, folders = {}) => {
    const { storage } = defaultVaultConfig({ sync });
    return planSync({ ...storage, folders: { ...storage.folders, ...folders } });
  };
  assert.equal(plan([]).mode, 'local');
  assert.equal(plan(['git']).mode, 'git');
  assert.equal(plan(['gdrive']).mode, 'gdrive');
  assert.equal(plan(['git', 'gdrive']).mode, 'hybrid');
  assert.deepEqual(plan(['git']).folders, { gdrive: [], git: [...VAULT_TIERS] });
  assert.deepEqual(plan(['gdrive', 'git']).folders, { gdrive: ['core', 'projects'], git: ['shared', 'skills'] });

  for (const sync of [[], ['git'], ['gdrive'], ['gdrive', 'git']] as Array<Array<'gdrive' | 'git'>>) {
    for (const core of SYNC_PROVIDER_IDS) {
      const p = plan(sync, { core });
      for (const rel of ['korsa.yaml', ...VAULT_TIERS.map((tier) => `${tier}/x.md`)]) {
        const owners = SYNC_PROVIDER_IDS.filter((id) => ownsVaultPath(p, id, rel));
        assert.equal(owners.length, sync.length ? 1 : 0, `${rel} with [${sync}]`);
      }
      assert.ok(!ownsVaultPath(p, 'gdrive', 'AGENTS.md') && !ownsVaultPath(p, 'git', 'AGENTS.md'));
    }
  }
});

test('Changing a setting keeps comments, and a wrong value never reaches the file', (t) => {
  const ctx = setup(t);
  fs.writeFileSync(ctx.file, `# my notes\n${fs.readFileSync(ctx.file, 'utf8')}budgets: # my limits\n`);

  assert.equal(changeSetting(ctx, 'budgets.agentsMdMaxLines', 150), 'written');
  assert.equal(changeSetting(ctx, 'budgets.agentsMdMaxLines', 150), 'skipped');
  assert.equal(changeSetting(ctx, 'storage.providers.git.enabled', true), 'written');
  const text = fs.readFileSync(ctx.file, 'utf8');
  assert.match(text, /^# my notes/);
  assert.match(text, /# my limits/);
  const cfg = loadVaultConfig(ctx.vaultDir);
  assert.equal(cfg.budgets?.agentsMdMaxLines, 150);
  assert.equal(planSync(cfg.storage).mode, 'git');

  for (const [key, value] of [
    ['defaultProject', '../escape'], ['targets', ['claude-code', 'nope']], ['targets', []], ['budgets.agentsMdMaxLines', 0],
    ['storage.providers.gdrive.space', 'attic'], ['storage.folders.core', 'dropbox'], ['storage.providers.git.branch', '--force'],
    ['vault.name', 'two\nlines'],
  ] as const) {
    assert.throws(() => changeSetting(ctx, key, value as never), new RegExp(`Invalid ${key.replaceAll('.', '\\.')}`), key);
  }
  assert.throws(() => changeSetting(ctx, 'vault.id', 'x'), /Unknown setting/);
  assert.throws(() => changeSetting(ctx, 'vault.name', ['sk-proj-', '1234567890abcdef'].join('')), /Blocked literal secret/);
  assert.equal(fs.readFileSync(ctx.file, 'utf8'), text);

  changeSetting(ctx, 'budgets.agentsMdMaxLines', undefined);
  assert.deepEqual([getSetting(ctx, 'budgets.agentsMdMaxLines').value, getSetting(ctx, 'budgets.agentsMdMaxLines').isSet], [180, false]);
});

test('Device settings stay out of the vault and keep what is already saved', async (t) => {
  const ctx = setup(t);
  const before = fs.readFileSync(ctx.file, 'utf8');
  changeSetting(ctx, 'author', 'Dana');
  changeSetting(ctx, 'deviceId', 'desk-1');
  assert.deepEqual(loadMachineConfig(ctx.homeDir), { version: 1, author: 'Dana', deviceId: 'desk-1' });
  // Setup rewrites its own answers only, so a saved dashboard look survives it.
  changeSetting(ctx, 'ui.theme', 'dark');
  await runSetup({ ...ctx, yes: true, deviceId: 'desk-2' });
  assert.equal(readUiPreferences(ctx.homeDir)['ui.theme'], 'dark');
  assert.equal(loadMachineConfig(ctx.homeDir).deviceId, 'desk-2');
  assert.throws(() => changeSetting(ctx, 'deviceId', 'Desk One'), /lowercase letters/);
  assert.equal(fs.readFileSync(ctx.file, 'utf8'), before);
});

test('The schema defaults match the defaults a vault really uses', () => {
  const defaults = defaultVaultConfig();
  for (const s of SETTINGS.filter((x) => x.scope === 'vault' && !/^(budgets|lint)\./.test(x.key))) {
    assert.deepEqual(readPath(defaults, s.key), s.default, s.key);
  }
  assert.equal(new Set(SETTINGS.map((s) => s.key)).size, SETTINGS.length);
});

test('Text input converts to the type of the setting', () => {
  const parse = (key: string, text: string) => parseSettingText(findSetting(key), text);
  assert.equal(parse('storage.providers.git.enabled', 'on'), true);
  assert.deepEqual(parse('targets', 'codex, codex,cursor'), ['codex', 'cursor']);
  assert.equal(parse('globalReserveTokens', '0'), 0);
  for (const [key, text] of [['globalReserveTokens', ''], ['globalReserveTokens', '1.5'], ['storage.providers.git.enabled', 'maybe'], ['targets', '']]) {
    assert.throws(() => parse(key, text), new RegExp(key.replaceAll('.', '\\.')));
  }
});

test('Keys of the earlier storage format fail with their replacement', () => {
  for (const old of ['sync: gdrive', 'include: [core]', 'gdrive:\n    space: drive', 'git:\n    enabled: true']) {
    assert.throws(() => parseVaultConfig(`version: 1\nstorage:\n  ${old}\n`), /was replaced by storage\./);
  }
});

test('korsa init, setup, and config turn sync providers on and off', async (t) => {
  const { vaultDir, homeDir } = setup(t);
  const mode = () => planSync(loadVaultConfig(vaultDir).storage).mode;
  await runSetup({ vaultDir, homeDir, yes: true, sync: ['git', 'gdrive'] });
  assert.equal(mode(), 'hybrid');
  await runSetup({ vaultDir, homeDir, yes: true });
  assert.equal(mode(), 'hybrid');
  assert.equal(await runCli(['config', 'set', 'storage.providers.gdrive.enabled', 'off', '--vault', vaultDir, '--home', homeDir]), 0);
  assert.equal(mode(), 'git');
  assert.equal(await runCli(['setup', '--vault', vaultDir, '--home', homeDir, '--sync', 'none', '--yes']), 0);
  assert.equal(mode(), 'local');
  await assert.rejects(runCli(['init', path.join(homeDir, 'v2'), '--sync', 'dropbox']), /Unknown sync provider "dropbox"/);
  assert.ok(listSettings({ vaultDir, homeDir }).some((s) => s.key === 'defaultVaultDir' && s.isSet));
});

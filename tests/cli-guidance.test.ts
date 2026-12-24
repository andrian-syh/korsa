// What the command line says to a person who does not know the way yet.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { loadVaultConfig } from '../src/core/config.js';
import { addTopicEntry } from '../src/core/memory.js';

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-guide-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [vault, home, empty] = ['vault', 'home', 'empty'].map((name) => path.join(root, name));
  fs.mkdirSync(empty);
  initVault({ vaultDir: vault, project: 'demo' });
  const lines: string[] = [];
  for (const method of ['log', 'warn', 'error'] as const) t.mock.method(console, method, (line: string) => lines.push(line));
  /** The exit code and everything that was printed. */
  const cli = async (args: string[], vaultDir = vault) => {
    lines.length = 0;
    const exit = await runCli([...args, '--vault', vaultDir, '--home', home]);
    return { exit, text: lines.join('\n') };
  };
  const config = path.join(vault, 'korsa.yaml');
  return { vault, empty, cli, config, edit: (from: string | RegExp, to: string) => fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(from, to)) };
}

test('Help explains the command it is asked about', async (t) => {
  const { cli } = setup(t);
  for (const args of [['sync', '--help'], ['help', 'sync']]) {
    const { exit, text } = await cli(args);
    assert.equal(exit, 0);
    assert.match(text, /^Usage:\n  korsa sync \[--global\]/);
    assert.match(text, /--workspace <dir>/);
    assert.doesNotMatch(text, /korsa setup|korsa cloud/);
  }
  assert.match((await cli(['ui', '-h'])).text, /korsa ui stop[^]*korsa ui autostart/);
  assert.doesNotMatch((await cli(['recall', '--help'])).text, /--workspace/);
  for (const [cmd, line] of [['mem', /korsa mem retract/], ['file', /korsa file list/], ['config', /korsa config unset/], ['cloud', /korsa cloud resolve/], ['git', /korsa git sync/]] as const) {
    assert.match((await cli([cmd, '--help'])).text, line);
    // Help never runs the subcommand it stands behind.
    assert.match((await cli([cmd, 'sync', '--help'])).text, line);
  }
  for (const args of [['--help'], ['help'], ['nonsense', '--help']]) assert.match((await cli(args)).text, /korsa setup[^]*korsa ui/);
});

test('korsa file list shows one folder at a time', async (t) => {
  const { vault, empty, cli } = setup(t);
  initVault({ vaultDir: vault, project: 'second' });
  addTopicEntry({ vaultDir: vault, project: 'demo', topic: 'auth', title: 'Sign-in', text: 'x', actor: 'a' });
  assert.match((await cli(['file', 'list'])).text, /^core\/  \(2 files\)\nprojects\/  \(\d+ files\)\nskills\/  \(1 file\)\nkorsa\.yaml$/);
  assert.match((await cli(['file', 'list', 'projects'])).text, /^projects\/demo\/  \(5 files\)\nprojects\/second\/  \(4 files\)$/);
  for (const name of ['projects/demo/topics', './projects/demo/topics/', 'projects\\demo\\topics']) {
    assert.equal((await cli(['file', 'list', name])).text, 'projects/demo/topics/auth.md  Sign-in', name);
  }
  const json = JSON.parse((await cli(['file', 'list', 'core', '--json'])).text) as { folders: unknown[]; files: Array<{ path: string; title: string }> };
  assert.deepEqual([json.folders, json.files.map((f) => [f.path, f.title])], [[], [['core/invariants.md', 'Global Invariants'], ['core/profile.md', 'Operator Profile']]]);
  for (const name of ['projects/dem', 'nothing', '../', 'core/profile.md']) await assert.rejects(cli(['file', 'list', name]), /has no folder/, name);
  await assert.rejects(cli(['file', 'list'], empty), /There is no vault/);
});

test('An error names the next step', async (t) => {
  const { vault, empty, cli } = setup(t);
  await assert.rejects(cli(['file', 'new', 'topic', 'x', '--description', 'd']), /cannot create "topic"\. Expected: rule \| skill \| agent\. A topic starts with its first fact: korsa mem add/);
  await assert.rejects(cli(['file', 'read', 'topics/auth.md']), /A path starts with core\/, projects\/<project>\//);
  const work = path.join(empty, 'work');
  const drift = await cli(['check', '--workspace', work]);
  assert.equal(drift.exit, 1);
  assert.match(drift.text, /DRIFT missing: [^]*run "korsa sync" with the same options/);
  await cli(['sync', '--workspace', work]);
  assert.doesNotMatch((await cli(['check', '--workspace', work])).text, /run "korsa sync"/);

  assert.match((await cli(['config', 'list'], empty)).text, /^WARN: No korsa\.yaml at/);
  assert.match((await cli(['config', 'get', 'targets'], empty)).text, /^WARN: No korsa\.yaml at/);
  assert.doesNotMatch((await cli(['config', 'get', 'ui.theme'], empty)).text, /WARN/);
  assert.doesNotMatch((await cli(['config', 'list'], vault)).text, /WARN/);
});

test('A misspelled key in korsa.yaml is reported, and every known one is not', async (t) => {
  const { vault, cli, edit } = setup(t);
  assert.doesNotMatch((await cli(['check'])).text, /UNKNOWN_SETTING/);
  edit('targets:', 'targetz:');
  edit('    git:', '    gti: {}\n    git:');
  const { text } = await cli(['check']);
  for (const key of ['targetz', 'storage.providers.gti']) assert.ok(text.includes(`korsa.yaml has "${key}", which korsa does not know`), key);
  assert.equal(text.match(/UNKNOWN_SETTING/g)!.length, 2);
  assert.equal(loadVaultConfig(vault).targets.length, 6);
});

test('korsa doctor finishes on a vault that is broken', async (t) => {
  const { vault, cli, config, edit } = setup(t);
  const good = fs.readFileSync(config, 'utf8');
  for (const broken of ['a: [\n', good.replace('defaultProject: demo', 'defaultProject: Not A Slug')]) {
    fs.writeFileSync(config, broken);
    const { exit, text } = await cli(['doctor']);
    assert.equal(exit, 1);
    assert.match(text, /\[OK\] plane-b-paths/);
    assert.match(text, /\[FAIL\] korsa\.yaml: /);
    assert.ok(text.includes(`Fix it in "${config}"`), text);
  }
  edit(/^[^]*$/, good);
  fs.writeFileSync(path.join(vault, 'projects/demo/rules/bad.md'), '---\ntrigger: nope\n---\n');
  const { exit, text } = await cli(['doctor']);
  assert.equal(exit, 1);
  assert.match(text, /\[OK\] storage-mode[^]*\[FAIL\] compile-and-budget: .*bad\.md/);
});

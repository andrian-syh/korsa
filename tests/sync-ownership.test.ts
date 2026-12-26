import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { initVault } from '../src/cli/init.js';
import { changeSetting } from '../src/core/settings-store.js';
import type { SyncProviderId } from '../src/core/types.js';
import { saveStoredDriveAuth, SCOPE_DRIVE_FILE } from '../src/sync/gdrive-oauth.js';
import { connectGit } from '../src/sync/git-engine.js';
import { describeFiles, resolveConflict, syncProviders } from '../src/sync/provider.js';
import { FakeGoogleDriveServer } from './helpers/fake-drive.js';
import { device, git, gitHome, PROFILE, tempDir, vaultIdOf, withFullDisk } from './helpers/git-devices.js';

const RULE = 'projects/demo/rules/r.md';
const ADDED = 'projects/demo/rules/added.md';
const rule = (text: string) => `---\ntrigger: manual\n---\n${text}\n`;
const profile = (text: string) => `---\nid: profile\ntype: core\n---\n${text}\n`;

/** Two devices with a fake Drive and a real Git remote. The second one starts from a copy of korsa.yaml alone. */
function pair(t: TestContext) {
  const drive = new FakeGoogleDriveServer();
  const bare = path.join(tempDir(t), 'r.git');
  git(gitHome, 'init', '-q', '--bare', bare);
  const make = (name: string) => {
    const d = device(t, path.join(tempDir(t), name), name);
    saveStoredDriveAuth({ version: 1, clientId: 'c', scope: SCOPE_DRIVE_FILE, accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3.6e6, tokenType: 'Bearer' }, d.homeDir);
    const set = (values: Record<string, string | boolean>) => Object.entries(values).forEach(([key, value]) => changeSetting(d.ctx, `storage.${key}`, value));
    const run = (fetchImpl = drive.fetchImpl, only?: SyncProviderId) => syncProviders({ ...d.ctx, fetchImpl }, only);
    const ok = async () => {
      const runs = await run();
      assert.ok(runs.every((r) => r.report && r.report.conflicts.length === 0), `${name}: ${JSON.stringify(runs)}`);
      return runs;
    };
    return { ...d, set, run, ok };
  };
  const [a, b] = [make('a'), make('b')];
  initVault({ vaultDir: a.vaultDir, project: 'demo', sync: ['gdrive'] });
  a.put(RULE, rule('one'));
  a.put('shared/rules/team.md', rule('team'));
  const join = async () => {
    b.put('korsa.yaml', a.read('korsa.yaml'));
    if (/git:\s+enabled: true/.test(a.read('korsa.yaml'))) await connectGit(b.vaultDir, bare);
    await b.ok();
  };
  const hybrid = async (settings: Record<string, string> = {}) => {
    await connectGit(a.vaultDir, bare);
    a.set({ 'providers.git.enabled': true, ...settings });
    await a.ok();
    await join();
  };
  return { drive, bare, a, b, join, hybrid, remote: (rel: string) => git(bare, 'show', `main:${rel}`) };
}

// Git starts many processes, so the tests wait for each other as little as possible.
describe('Folders with a new owner', { concurrency: 4 }, () => {
  test('A second device joins with a copy of korsa.yaml, in every mode and without a conflict', async (t) => {
    for (const providers of [['gdrive'], ['gdrive', 'git'], ['git']]) {
      const { a, b, bare, hybrid, join } = pair(t);
      if (providers.includes('git')) {
        if (!providers.includes('gdrive')) a.set({ 'providers.gdrive.enabled': false });
        await hybrid();
      } else {
        await a.ok();
        await join();
      }
      for (const rel of [RULE, PROFILE, 'shared/rules/team.md', 'skills/memory-hygiene/SKILL.md']) assert.equal(b.read(rel), a.read(rel), `${providers.join()} ${rel}`);
      b.put('shared/rules/team.md', rule('from b'));
      await b.ok();
      await a.ok();
      assert.equal(a.read('shared/rules/team.md'), rule('from b'));
      if (providers.includes('git')) assert.match(git(bare, 'log', '--format=%(trailers:key=Korsa-Vault,valueonly)', 'main'), new RegExp(vaultIdOf(a.vaultDir)));
    }
  });

  test('A vault from Drive joins the repository of its other device, and differences become conflicts', async (t) => {
    const { drive, a, b, bare, join } = pair(t);
    await a.ok();
    await join();
    await connectGit(a.vaultDir, bare);
    a.set({ 'providers.git.enabled': true });
    await a.ok();
    b.put('shared/rules/team.md', rule('changed on b'));
    const alone = await b.run(undefined, 'gdrive');
    assert.deepEqual(alone[0].report?.received, ['korsa.yaml']);
    assert.equal((await b.run()).find((r) => r.provider === 'git')?.error?.code, 'no-repo');
    await connectGit(b.vaultDir, bare);
    const joined = (await b.run()).find((r) => r.provider === 'git');
    assert.deepEqual(joined?.report?.conflicts.map((c) => c.relPath), ['shared/rules/team.md']);
    assert.equal(b.read('shared/rules/team.md'), rule('changed on b'));
    await resolveConflict({ ...b.ctx, fetchImpl: drive.fetchImpl }, 'shared/rules/team.md', 'local');
    await b.ok();
    await a.ok();
    assert.equal(a.read('shared/rules/team.md'), rule('changed on b'));
  });

  test('A folder that moves from Drive to Git never puts older files over newer ones', async (t) => {
    const { a, b, hybrid, remote } = pair(t);
    await hybrid();
    a.set({ 'folders.projects': 'git' });
    a.put(RULE, rule('two'));
    a.put(ADDED, rule('added'));
    a.fact('Fact of a.');
    await a.ok();
    b.fact('Fact of b.');

    // Git reaches b before the new settings do, which is what once sent the older files back.
    await b.run(async () => { throw new TypeError('fetch failed'); });
    assert.ok(!b.has(ADDED));
    const late = (await b.run()).find((r) => r.provider === 'git');
    assert.deepEqual(late?.report?.conflicts.map((c) => c.relPath), [RULE]);
    assert.equal(b.read(RULE), rule('one'));
    await resolveConflict(b.ctx, RULE, 'remote');
    await b.ok();
    await a.ok();
    for (const d of [a, b]) {
      assert.equal(d.read(RULE), rule('two'));
      assert.equal(d.read(ADDED), rule('added'));
      assert.match(d.read('projects/demo/topics/auth.md'), /Fact of a\.[\s\S]*Fact of b\.|Fact of b\.[\s\S]*Fact of a\./);
    }
    assert.equal(remote(RULE).trimEnd(), rule('two').trimEnd());

    // Once taken over, a delete is a delete again.
    b.rm(ADDED);
    await b.ok();
    await a.ok();
    assert.ok(!a.has(ADDED));
  });

  test('A missing file in a folder that just moved to Git is not shown as deleted here', async (t) => {
    const { a, b, hybrid } = pair(t);
    await hybrid();
    a.set({ 'folders.projects': 'git' });
    a.put(ADDED, rule('added'));
    await a.ok();
    await b.run(undefined, 'git');
    await b.run(undefined, 'gdrive');
    assert.deepEqual((await describeFiles(b.ctx)).waiting.git, []);
    assert.ok((await syncProviders({ ...b.ctx, dryRun: true }, 'git'))[0].report?.sent.every((p) => p !== ADDED));
    await b.ok();
    assert.ok(b.has(ADDED));
  });

  test('A folder that goes to Drive and back keeps the newer files, also where Git still has old ones', async (t) => {
    const { a, b, join, hybrid } = pair(t);
    await a.ok();
    await join();
    await hybrid();
    a.set({ 'folders.shared': 'gdrive' });
    a.put('shared/rules/team.md', rule('written while on Drive'));
    await a.ok();
    await b.ok();
    await b.ok();
    assert.equal(b.read('shared/rules/team.md'), rule('written while on Drive'));
    a.set({ 'folders.shared': 'git' });
    await a.ok();
    await b.ok();
    await b.ok();
    for (const d of [a, b]) assert.equal(d.read('shared/rules/team.md'), rule('written while on Drive'));
  });

  test('New sync settings reach the other device through the provider it still uses', async (t) => {
    const onGit = { 'providers.gdrive.enabled': false };
    const cases: Array<{ name: string; from?: Record<string, string>; start: 'hybrid' | 'git' | 'gdrive'; to: Record<string, string | boolean> }> = [
      { name: 'core moves', start: 'hybrid', to: { 'folders.core': 'git' } },
      { name: 'Drive is turned off', start: 'hybrid', to: onGit },
      { name: 'Drive joins Git', start: 'git', to: { 'providers.gdrive.enabled': true } },
      { name: 'Git replaces Drive', start: 'gdrive', to: { ...onGit, 'providers.git.enabled': true } },
    ];
    await Promise.all(cases.map(async ({ name, start, to }) => {
      const { a, b, bare, join, hybrid } = pair(t);
      if (start === 'git') a.set(onGit);
      if (start === 'gdrive') {
        await a.ok();
        await join();
        await connectGit(a.vaultDir, bare);
      } else await hybrid();
      a.set(to);
      await a.ok();
      await b.run();
      assert.equal(b.read('korsa.yaml'), a.read('korsa.yaml'), name);
      // Told once: the old owner is not contacted again.
      assert.deepEqual((await a.ok()).flatMap((r) => r.report?.sent ?? []), [], name);

      if (start === 'gdrive') await connectGit(b.vaultDir, bare);
      a.put(PROFILE, profile(`after: ${name}`));
      await b.ok();
      await a.ok();
      await b.ok();
      assert.equal(b.read(PROFILE), profile(`after: ${name}`), name);
    }));
  });

  test('An open conflict in Git stays open while the settings move to another provider', async (t) => {
    const { a, b, hybrid } = pair(t);
    await hybrid({ 'folders.core': 'git', 'folders.projects': 'git' });
    b.put(RULE, rule('edit of b'));
    await b.ok();
    a.put(RULE, rule('edit of a'));
    a.set({ 'folders.core': 'gdrive' });
    for (let i = 0; i < 2; i++) {
      assert.deepEqual((await a.run()).find((r) => r.provider === 'git')?.report?.conflicts.map((c) => c.relPath), [RULE]);
      assert.equal(a.read(RULE), rule('edit of a'));
    }
    await resolveConflict(a.ctx, RULE, 'local');
    await a.ok();
    await b.ok();
    assert.equal(b.read(RULE), rule('edit of a'));
    assert.equal(b.read('korsa.yaml'), a.read('korsa.yaml'));
  });

  test('An edit that never reached the remote is still an edit when its folder comes back to Git', async (t) => {
    const { a, b, bare, hybrid } = pair(t);
    await hybrid({ 'folders.projects': 'git' });
    const hook = path.join(bare, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    a.put(RULE, rule('edit of a'));
    assert.ok((await a.run()).some((r) => r.error));
    fs.rmSync(hook);
    b.put(RULE, rule('edit of b'));
    await b.ok();
    a.set({ 'folders.projects': 'gdrive' });
    await a.ok();
    a.set({ 'folders.projects': 'git' });
    assert.deepEqual((await a.run()).find((r) => r.provider === 'git')?.report?.conflicts.map((c) => c.relPath), [RULE]);
    assert.equal(a.read(RULE), rule('edit of a'));
  });

  test('A file that is too large does not keep the new settings from the other device', async (t) => {
    const { a, b, hybrid } = pair(t);
    await hybrid({ 'folders.core': 'git' });
    a.put('projects/demo/big.md', 'x'.repeat(6 * 1024 * 1024));
    a.set({ 'folders.core': 'gdrive' });
    assert.equal((await a.run()).find((r) => r.provider === 'gdrive')?.error?.code, 'too-large');
    await b.run();
    assert.equal(b.read('korsa.yaml'), a.read('korsa.yaml'));
  });

  test('A restore from Drive that stops halfway deletes nothing on Drive', async (t) => {
    const { a, b, join } = pair(t);
    await a.ok();
    await join();
    for (const folder of ['core', 'projects', 'shared', 'skills']) fs.rmSync(path.join(b.vaultDir, folder), { recursive: true });
    await withFullDisk(b.vaultDir, async () => assert.ok((await b.run())[0].error));
    assert.deepEqual((await b.ok())[0].report?.sent, []);
    for (const rel of [PROFILE, RULE, 'shared/rules/team.md']) assert.equal(b.read(rel), a.read(rel));
  });

  test('The only file in the folders of Git can be deleted', async (t) => {
    const { a, b, hybrid } = pair(t);
    await hybrid({ 'folders.skills': 'gdrive' });
    a.rm('shared/rules/team.md');
    await a.ok();
    await b.ok();
    assert.deepEqual([a, b].map((d) => d.has('shared/rules/team.md')), [false, false]);
  });

  test('A provider that is gone is told nothing, says so once, and stops nothing', async (t) => {
    const { a, hybrid } = pair(t);
    await hybrid();
    a.set({ 'providers.gdrive.enabled': false });
    fs.rmSync(a.homeDir, { recursive: true });
    fs.mkdirSync(a.homeDir);
    // Without any record of the earlier owner there is nothing to tell.
    assert.deepEqual((await a.ok()).map((r) => r.provider), ['git']);

    const { a: c, hybrid: again } = pair(t);
    await again();
    c.set({ 'providers.gdrive.enabled': false });
    const offline = async () => { throw new TypeError('fetch failed'); };
    const failed = (await c.run(offline)).find((r) => r.provider === 'gdrive');
    assert.match(failed?.error?.message ?? '', /do not know the new sync settings/);
    assert.equal((await c.run()).find((r) => r.provider === 'gdrive')?.report?.sent[0], 'korsa.yaml');
    assert.deepEqual((await c.ok()).map((r) => r.provider), ['git']);
  });
});

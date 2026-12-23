import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { initVault } from '../src/cli/init.js';
import { listVersions } from '../src/core/history.js';
import { loadProjectMemory } from '../src/core/memory.js';
import { connectGit } from '../src/sync/git-engine.js';
import { resolveConflict } from '../src/sync/provider.js';
import { loadConflicts, SyncError } from '../src/sync/sync-store.js';
import { code, device, git, gitHome, PROFILE, tempDir, twoDevices, vaultIdOf } from './helpers/git-devices.js';

test('Two devices share a vault through Git, and memory merges by itself', async (t) => {
  const { a, b, remote, bare } = await twoDevices(t);
  a.put(PROFILE, 'from a\n');
  a.put('shared/rules/new.md', '---\ntrigger: manual\n---\nx\n');
  a.fact('fact from a');
  assert.deepEqual((await a.sync()).sent.sort(), ['core/profile.md', 'projects/demo/topics/auth.md', 'shared/rules/new.md']);
  assert.deepEqual((await b.sync()).received.sort(), ['core/profile.md', 'projects/demo/topics/auth.md', 'shared/rules/new.md']);
  assert.equal(b.read(PROFILE), 'from a\n');
  assert.equal(listVersions(b.ctx, PROFILE).length, 1);

  // Both sides add a fact at the same place, which Git alone cannot merge.
  a.fact('second from a');
  b.fact('second from b');
  a.rm('shared/rules/new.md');
  await a.sync();
  const merged = await b.sync();
  assert.deepEqual([merged.merged, merged.received, merged.conflicts], [['projects/demo/topics/auth.md'], ['shared/rules/new.md'], []]);
  assert.ok(!b.has('shared/rules/new.md'));
  await a.sync();
  for (const d of [a, b]) {
    assert.deepEqual(loadProjectMemory(d.vaultDir, 'demo').topics[0].entries.map((e) => e.text).sort(), ['fact from a', 'second from a', 'second from b']);
    assert.equal(d.git('status', '--porcelain', '--', 'core', 'projects', 'shared', 'skills').replace(/^\?\? .*catalog\.yaml$/m, ''), '');
  }
  assert.equal(git(bare, 'rev-parse', 'main'), a.git('rev-parse', 'HEAD'));
  assert.doesNotMatch(git(bare, 'ls-tree', '-r', '--name-only', 'main'), /catalog\.yaml/);
  assert.match(remote('projects/demo/topics/auth.md'), /second from a[\s\S]*second from b|second from b[\s\S]*second from a/);
  const idle = await a.sync();
  assert.deepEqual([idle.sent, idle.received, idle.merged], [[], [], []]);
});

test('A real conflict pauses the merge until a person chooses, in both directions', async (t) => {
  for (const keep of ['local', 'remote'] as const) {
    const { a, b, remote } = await twoDevices(t);
    const id = vaultIdOf(b.vaultDir);
    a.put(PROFILE, 'from a\n');
    a.put('core/extra.md', 'also from a\n');
    await a.sync();
    b.put(PROFILE, 'from b\n');
    const first = await b.sync();
    assert.deepEqual(first.conflicts.map((c) => c.relPath), [PROFILE]);
    // Nothing of the merge reaches the vault or the remote while a decision is open.
    assert.equal(b.read(PROFILE), 'from b\n');
    assert.ok(!b.has('core/extra.md'));
    assert.equal(remote(PROFILE), 'from a');
    assert.equal((await b.sync()).conflicts.length, 1);
    assert.equal(loadConflicts(id, b.homeDir).length, 1);

    await resolveConflict(b.ctx, PROFILE, keep);
    assert.equal(loadConflicts(id, b.homeDir).length, 0);
    assert.deepEqual((await b.sync()).conflicts, []);
    const winner = keep === 'local' ? 'from b' : 'from a';
    assert.equal(b.read(PROFILE).trim(), winner);
    assert.equal(remote(PROFILE), winner);
    assert.ok(b.has('core/extra.md'));
    if (keep === 'remote') assert.ok(listVersions(b.ctx, PROFILE).length > 0);
    await a.sync();
    assert.equal(a.read(PROFILE).trim(), winner);
  }
});

test('Deleted on one side and changed on the other is a conflict, and a rejected version can come back', async (t) => {
  const { a, b, remote } = await twoDevices(t);
  a.rm(PROFILE);
  await a.sync();
  b.put(PROFILE, 'still needed\n');
  assert.equal((await b.sync()).conflicts[0].remoteId, 'deleted');
  await resolveConflict(b.ctx, PROFILE, 'local');
  // The other device changes the file once more, so the earlier choice does not cover it.
  a.put(PROFILE, 'back again\n');
  await a.sync();
  assert.equal((await b.sync()).conflicts.length, 1);
  await resolveConflict(b.ctx, PROFILE, 'local');
  await b.sync();
  assert.equal(remote(PROFILE), 'still needed');

  a.put('core/invariants.md', 'changed\n');
  await a.sync();
  b.rm('core/invariants.md');
  assert.equal((await b.sync()).conflicts.length, 1);
  await resolveConflict(b.ctx, 'core/invariants.md', 'local');
  await b.sync();
  assert.throws(() => remote('core/invariants.md'));
});

test('Sync leaves the other work of the user in the repository alone', async (t) => {
  const { a, b } = await twoDevices(t);
  b.put('notes.txt', 'mine\n');
  b.git('add', 'notes.txt');
  b.put('AGENTS.md', 'generated\n');
  b.put(PROFILE, 'from b\n');
  a.put('core/new.md', 'n\n');
  await a.sync();
  await b.sync();
  assert.equal(b.git('diff', '--cached', '--name-only'), 'notes.txt');
  assert.doesNotMatch(b.git('ls-tree', '-r', '--name-only', 'HEAD'), /notes|AGENTS/);

  // A file outside the vault folders arrives, unless it would overwrite uncommitted work.
  a.put('README.md', 'hello\n');
  a.git('add', 'README.md');
  a.git('commit', '-q', '-m', 'docs: add readme');
  await a.sync();
  b.put('README.md', 'my own\n');
  await assert.rejects(b.sync(), code('changed'));
  assert.equal(b.read('README.md'), 'my own\n');
  b.rm('README.md');
  assert.deepEqual((await b.sync()).received, ['README.md']);
});

test('Two pushes at the same time end in one history without a forced push', async (t) => {
  const { a, b, bare } = await twoDevices(t);
  a.put('core/a.md', 'a\n');
  b.put('core/b.md', 'b\n');
  // Pushes the commit of A after B has fetched, which is the moment a race would hit.
  const hook = path.join(b.vaultDir, '.git', 'hooks', 'pre-push');
  const marker = path.join(gitHome, 'raced');
  fs.rmSync(marker, { force: true });
  const posix = (p: string) => p.replaceAll('\\', '/');
  a.git('add', 'core/a.md');
  a.git('commit', '-q', '-m', 'docs: from a');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\nif [ ! -f "${posix(marker)}" ]; then\n  touch "${posix(marker)}"\n  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\n  git -C "${posix(a.vaultDir)}" push -q origin main\nfi\nexit 0\n`, { mode: 0o755 });
  await b.sync();
  assert.ok(fs.existsSync(marker));
  await a.sync();
  const files = git(bare, 'ls-tree', '-r', '--name-only', 'main');
  assert.match(files, /core\/a\.md[\s\S]*core\/b\.md/);
  assert.equal(git(bare, 'rev-parse', 'main'), a.git('rev-parse', 'HEAD'));
});

test('Secrets, links, and broken states stop a sync with a code', async (t) => {
  const { a, b, bare, log } = await twoDevices(t);
  const secret = ['ghp_', 'a1b2c3d4e5f6'].join('');
  const before = log().length;
  a.put('core/key.md', secret);
  await assert.rejects(a.sync(), /Blocked literal secret/);
  // The user committed it by hand, then removed it: the push would still publish it.
  a.git('add', 'core/key.md');
  a.git('commit', '-q', '-m', 'docs: oops');
  a.git('rm', '-q', 'core/key.md');
  a.git('commit', '-q', '-m', 'docs: remove');
  await assert.rejects(a.sync(), code('secret'));
  assert.equal(log().length, before);

  // A link that another tool committed never lands in the vault.
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: b.vaultDir, input: '/etc/passwd', encoding: 'utf8' }).trim();
  b.git('update-index', '--add', '--cacheinfo', `120000,${blob},core/link.md`);
  b.git('commit', '-q', '-m', 'docs: link');
  b.git('push', '-q', 'origin', 'HEAD:main');
  a.git('reset', '-q', '--hard', 'HEAD~2');
  await assert.rejects(a.sync(), /as a link/);
  assert.ok(!a.has('core/link.md'));

  a.git('checkout', '-q', '-b', 'other');
  await assert.rejects(a.sync(), code('wrong-branch'));
  a.git('checkout', '-q', 'main');
  fs.writeFileSync(path.join(a.vaultDir, '.git', 'MERGE_HEAD'), a.git('rev-parse', 'HEAD'));
  await assert.rejects(a.sync(), code('unfinished'));
  fs.rmSync(path.join(a.vaultDir, '.git', 'MERGE_HEAD'));
  a.git('remote', 'set-url', 'origin', 'https://me:hunter22@example.com/x.git');
  await assert.rejects(a.sync(), code('password-url'));
  a.git('remote', 'remove', 'origin');
  await assert.rejects(a.sync(), code('no-remote'));
  for (const url of ['https://me:pw@example.com/x', '--upload-pack=x', 'ext::sh -c id', '']) await assert.rejects(connectGit(a.vaultDir, url), SyncError, url);

  const other = path.join(tempDir(t), 'c');
  initVault({ vaultDir: other, project: 'demo', sync: ['git'] });
  const c = device(t, other, 'c');
  await assert.rejects(c.sync(), code('no-repo'));
  await connectGit(other, bare);
  await assert.rejects(c.sync(), code('unrelated'));
});

test('A large vault arrives with a few Git processes, not one for each file', async (t) => {
  const { a, b } = await twoDevices(t);
  for (let i = 0; i < 400; i++) a.put(`skills/memory-hygiene/references/n${i}.md`, `note ${i}\n`);
  await a.sync();
  const start = Date.now();
  assert.equal((await b.sync()).received.length, 400);
  assert.ok(Date.now() - start < 30_000, `took ${Date.now() - start} ms`);
  assert.equal(b.read('skills/memory-hygiene/references/n399.md'), 'note 399\n');
});
